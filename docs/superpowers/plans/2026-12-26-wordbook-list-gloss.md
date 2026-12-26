# 单词书列表：音标与中文翻译列 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 单词书列表每行显示音标与简洁释义（默认显示，顶部开关隐藏中文翻译），数据读自词典缓存，缺词由后台预取与回填补齐。

**Architecture:** 后端在写入词典缓存时同事务盖一份轻量「列表摘要」（`brief`），`wordbook` 接口 LEFT JOIN 缓存带出 `phonetic`/`gloss` 两个就绪字符串；未缓存的词在家长打开列表时按需补入预取队列。预取完成后若无可缓存数据，把票据标记为已尝试（`expires_at=NULL`），防止查无结果的词被回填反复重查。前端新增两列与开关（localStorage 持久化），列表打开期间每 5 秒轮询补齐缺口。

**Tech Stack:** Python（FastAPI/psycopg2，现有 `domain.py`/`dictionary.py`/`private_store.py`）、React+TypeScript（`words.tsx`/`shared.tsx`/`words.css`）、unittest + Playwright 浏览器验收（`english_learning_acceptance.cjs`/`english_dictionary_acceptance.cjs`）。

**Spec:** `docs/superpowers/specs/2026-12-26-wordbook-list-gloss-design.md`

## Global Constraints

- 不做否定缓存（现有测试契约 `test_network_outside_transaction_revision_fence_and_no_negative_cache`）：查无结果（suggestions/missing）的词每次打开详情仍实时查询有道。
- 列表本身不发起查词；有道请求只经现有 `lookup()` 与预取机制（约每秒一个、失败保留旧数据、60 秒退避）。
- 回填票据只在查看者是孩子家长（active parent）时写入；成员查看列表不产生任何写入。
- 显示口径（规格固定值）：音标 `/<英音标>/`，缺英音用美音；翻译 `v. 喝，饮；n. 饮料` 格式（`pos + 空格 + zh` 用全角 `；` 连接）。
- 开关 localStorage key 为 `english-learning:show-translation`，值 `'1'`/`'0'`，缺省（无 key）= 显示。
- 部署到本地开发环境必须递增 `plugins/english-learning/plugin.json` 的 `version`（同版本不可覆盖），本计划完成后为 `1.0.53`。
- 测试命令前缀（数据库测试）：`LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest …`；浏览器验收经 `ENGLISH_LEARNING_PACKAGE=<新打包产物> ENGLISH_LEARNING_BROWSER=1`（单词书）或 `ENGLISH_DICTIONARY_BROWSER=1`（词典）触发，两者都在 `tests/backend/test_english_packaged.py` 内启动。每次改插件前端后必须重新 `node scripts/build_plugin.mjs english-learning && .venv/bin/python scripts/package_plugin.py --plugin english-learning --allow-dirty` 再跑打包测试。

## Review Focus

1. 非家长访问者（`require_parent` 不通过，如 `role='admin'` 的 `admin`、无成员关系的 `outsider`）查看列表不能写入回填票据——否则预取认领后被 403 丢弃，且该票据会占位一轮、挡住家长的插入（put_if_absent 不覆盖）。注意测试库用户 `member` 的 `role` 是 `'parent'` 且有成员关系，能通过 `require_parent`，不是本条的反例。→ Task 3 测试 `test_non_parent_read_enqueues_nothing`。
2. 查无结果的词（如 `appple`）不能被回填反复重查（会形成每秒一次的死循环）。→ Task 3 测试 `test_attempted_without_data_ticket_blocks_re_enqueue`。
3. 超大词条缓存分块存储（`parts`）时，列表摘要必须仍可读。→ Task 2 测试 `chunked entry still exposes brief`。
4. 旧版缓存记录（无 `brief`，甚至无 `headwordPhones`）必须从 `data` 派生显示，不能空白。→ Task 2 测试 `legacy record derives display`。
5. 移动端（390px）加两列后表格不得横向溢出；开关新增一个 `role="switch"`、轮询新增 `wordbook` 请求，既有验收断言必须同步。→ Task 4 验收修改（switch 计数、routes 窗口过滤、wordGap）。

---

### Task 1: `dictionary.list_display` 纯函数

**Files:**
- Modify: `backend/lele_growth/english_learning/dictionary.py`
- Test: `tests/backend/test_english_dictionary.py`（`DictionaryParserTests`）

**Interfaces:**
- Consumes: `youdao.parse` 产物中 `headwordPhones`（`[{locale: 'uk'|'us', ipa: str, …}]`）、`phones`（同形）、`commonMeanings`（`[{pos: str, zh: str}]`）。
- Produces: `list_display(data: dict) -> dict`，返回 `{'phonetic': str, 'gloss': str}`。Task 2/3 依赖此签名。

- [ ] **Step 1: 写失败测试**

```python
def test_list_display_phonetic_and_compact_gloss(self):
    school = fake_fetch('school', 'core', 0)
    self.assertEqual(dictionary.list_display(school),
                     {'phonetic': '/skuːl/', 'gloss': 'n. 学校；学院，系；学业，上课'})
    classroom = fake_fetch('classroom', 'core', 0)
    self.assertEqual(dictionary.list_display(classroom)['phonetic'],
                     '/ˈklɑːsruːm; ˈklɑːsrʊm/')
    # 无词头音标时按读音合并派生；两样都没有则留空
    legacy = {**classroom, 'headwordPhones': []}
    self.assertEqual(dictionary.list_display(legacy)['phonetic'],
                     '/ˈklɑːsruːm; ˈklɑːsrʊm/')
    self.assertEqual(dictionary.list_display({}), {'phonetic': '', 'gloss': ''})
    # 词性为空时只留中文；多词性用全角分号连接
    self.assertEqual(dictionary.list_display(
        {'commonMeanings': [{'pos': '', 'zh': '查阅，查找'}, {'pos': 'v.', 'zh': '喝，饮'}]})['gloss'],
        '查阅，查找；v. 喝，饮')
```

- [ ] **Step 2: 运行确认失败**

Run: `PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_dictionary.DictionaryParserTests.test_list_display_phonetic_and_compact_gloss -v`
Expected: FAIL（`AttributeError: module … has no attribute 'list_display'`）

- [ ] **Step 3: 实现 `list_display(data: dict) -> dict`（`dictionary.py`，`CACHE` 定义附近）**

派生顺序（规格：英音标，缺英音用美音）：`headwordPhones` 中 `locale=='uk'` 且有 `ipa`（整条标签，含多音变体） → `locale=='us'` 同理 → `phones` 里 uk 条目 ipa 用 `'; '`（半角分号+空格，与前端 `pronunciations.headwordPhones` 的拼法一致）拼接 → us 同理。非空时整段包一层 `/…/`。`gloss` = `commonMeanings` 中 `zh` 非空行按 `f'{pos} {zh}'.strip()` 用全角 `'；'` 连接。缺字段按空值处理（`data.get(key) or []`），整个函数不抛异常。

- [ ] **Step 4: 运行确认通过**

Run: 同 Step 2 命令，Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/lele_growth/english_learning/dictionary.py tests/backend/test_english_dictionary.py
git commit -m "feat(english-learning): derive list phonetic and gloss from dictionary data"
```

---

### Task 2: 缓存写入 `brief` + `wordbook` 返回 `phonetic`/`gloss`

**Files:**
- Modify: `backend/lele_growth/english_learning/dictionary.py`（`_save`）
- Modify: `backend/lele_growth/english_learning/domain.py`（`wordbook`，约 140-171 行）
- Modify: `tests/backend/test_english_packaged.py`（117-120 行精确相等断言）
- Test: `tests/backend/test_english_dictionary.py`（`DictionaryStorageTests`）

**Interfaces:**
- Consumes: Task 1 的 `list_display`。
- Produces:
  - `_save(cur, scope, collection, key, version, result)` 行为扩展：`collection == CACHE['core']` 时，payload 增加 `brief = list_display(result)`（`data`/`parts` 路径都盖）。
  - `wordbook` 每行新增两个字符串字段：`phonetic: str`、`gloss: str`（查不到为 `''`）。Task 4 前端 `Word` 类型与此对应。

- [ ] **Step 1: 写失败测试**（`DictionaryStorageTests`）

```python
def test_wordbook_exposes_phonetic_and_gloss_from_cache(self):
    body = self.add()                      # school，导入后进预取队列
    dictionary.prefetch_one(self.service)  # 写入缓存（fake_fetch）
    row, = domain.handle(self.transact, 'wordbook', {})['words']
    self.assertEqual(row['phonetic'], '/skuːl/')
    self.assertEqual(row['gloss'], 'n. 学校；学院，系；学业，上课')

def test_chunked_entry_still_exposes_brief(self):
    body = self.add()
    large = deepcopy(fake_fetch('school', 'core', 0))
    large['senses'][0]['zh'] = '词义' * 12000     # 触发分块存储
    self.fetch.side_effect = lambda *a: large
    dictionary.prefetch_one(self.service)
    self.assertIsNotNone(self.transact(lambda c, s: private_store.get(
        c, s, dictionary.CACHE['core'], body['id'] + ':0')))
    self.fetch.side_effect = fake_fetch
    row, = domain.handle(self.transact, 'wordbook', {})['words']
    self.assertEqual(row['phonetic'], '/skuːl/')

def test_legacy_record_derives_display(self):
    # 旧版导入（domain 'import'，与打包测试 legacy_import 同路径，不进预取队列）
    domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['classroom'],
                                           'operationId': str(uuid4())})
    word, = domain.handle(self.transact, 'wordbook', {})['words']
    old = fake_fetch('classroom', 'core', 0)
    old.pop('headwordPhones')                    # 1.0.42 形态：无 brief、无 headwordPhones
    self.transact(lambda c, s: private_store.put(
        c, s, dictionary.CACHE['core'], word['id'],
        {'version': word['version'], 'formatVersion': 2, 'data': old}))
    row, = domain.handle(self.transact, 'wordbook', {})['words']
    self.assertEqual(row['phonetic'], '/ˈklɑːsruːm; ˈklɑːsrʊm/')   # 从 phones 变体派生
    self.assertEqual(row['gloss'], 'n. 教室，课堂（教学环境）')
```

（`self.add()` 导入 `school`/`SCHOOL` 并进预取队列；`domain.handle(self.transact, 'import', …)` 产生无票据旧词。`fake_fetch('classroom', 'core', 0)` 的简洁释义为 `n. 教室，课堂（教学环境）`，与 Task 5 词典验收断言一致。）

- [ ] **Step 2: 运行确认失败**

Run: `LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_dictionary.DictionaryStorageTests -v`
Expected: 新增三条 FAIL（`KeyError: 'phonetic'` 等）

- [ ] **Step 3a: 实现 `_save` 盖章**（`dictionary.py`）

在 `payload = dict(version=…, formatVersion=…, data=result)` 与分块分支的 `payload = dict(…, parts=len(chunks))` 两处都加入 `brief=list_display(result)`（仅 `collection == CACHE['core']`；`more` 分区不加）。

- [ ] **Step 3b: 实现 `wordbook` 提取**（`domain.py`）

SQL 在 `FROM lele.plugin_private_records word` 后加：

```sql
LEFT JOIN lele.plugin_private_records dict
  ON dict.child_id=word.child_id AND dict.plugin_id=word.plugin_id
 AND dict.collection=%s AND dict.record_id=word.record_id
```

SELECT 追加四列：`dict.payload->'brief'`、`dict.payload->'data'->'headwordPhones'`、`dict.payload->'data'->'commonMeanings'`、`dict.payload->'data'->'phones'`（`CACHE['core']` 以参数传入）。行组装时：`brief` 是 dict 就直接取其 `phonetic`/`gloss`；否则用三个 `data` 片段拼 dict 调 `dictionary.list_display(...)`；全缺时填 `''`。单词行 dict 在 `printed` 旁增加 `'phonetic': …, 'gloss': …`。

- [ ] **Step 3c: 更新打包测试的精确相等断言**（`test_english_packaged.py` 117-120）

`self.assertEqual(saved_word, {'id':bat, …, 'printed':0, 'phonetic':'', 'gloss':''})`（bat 此时无缓存 → 两字段为空串）。

- [ ] **Step 4: 运行确认通过**

Run: 同 Step 2 + `LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_packaged tests.backend.test_english_dictionary -v`（后者无 `ENGLISH_LEARNING_PACKAGE` 时打包测试自动跳过属正常，加上包跑见 Task 5/6）
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/lele_growth/english_learning/dictionary.py backend/lele_growth/english_learning/domain.py tests/backend/test_english_dictionary.py tests/backend/test_english_packaged.py
git commit -m "feat(english-learning): carry phonetic and gloss in wordbook rows"
```

---

### Task 3: 旧词回填 + 预取「已尝试」票据（防重查循环）

**Files:**
- Modify: `backend/lele_growth/plugins/private_store.py`
- Modify: `backend/lele_growth/english_learning/dictionary.py`（新增 `enqueue_missing`；`prefetch_one` 收尾逻辑）
- Modify: `backend/lele_growth/english_learning/domain.py`（`wordbook` 尾部回填调用）
- Modify: `tests/backend/test_english_packaged.py`（226-246 行预取断言）
- Test: `tests/backend/test_english_dictionary.py`（`DictionaryStorageTests`）

**Interfaces:**
- Produces:
  - `private_store.put_if_absent(cur, current, collection, record_id, payload, *, expires_at=None) -> bool`：`INSERT … ON CONFLICT DO NOTHING`，插入成功为 True。
  - `dictionary.enqueue_missing(cur, scope, items: list[dict]) -> int`：查看者不是 active parent 或 `save_enabled()` 为假时返回 0；否则对每个 `{id, version}` 以 `put_if_absent` 写预取票据（`expires_at=now()`），返回插入数。
  - `prefetch_one` 收尾：查询正常完成但缓存无记录 → `UPDATE … SET expires_at=NULL`（标记已尝试、不可再被认领）；查询完成且有缓存、或抛错（除保留中的 `dictionary_unavailable`）→ 按现状 `DELETE`。

- [ ] **Step 1: 写失败测试**（`DictionaryStorageTests`；`fake_fetch('appple')` 返回 suggestions，查无结果）

```python
def test_wordbook_backfills_legacy_words_once(self):
    # 旧版导入（与打包测试 legacy_import 同路径）：无预取票据、无缓存
    domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['school'],
                                           'operationId': str(uuid4())})
    row, = domain.handle(self.transact, 'wordbook', {})['words']
    self.assertEqual((row['phonetic'], row['gloss']), ('', ''))  # 未缓存留空
    self.assertEqual(self.fetch.call_count, 0)                   # 列表只读，不查词
    dictionary.prefetch_one(self.service)                       # 回填票据被预取消费
    self.assertEqual(self.fetch.call_count, 1)
    row, = domain.handle(self.transact, 'wordbook', {})['words']
    self.assertEqual((row['phonetic'], row['gloss']),
                     ('/skuːl/', 'n. 学校；学院，系；学业，上课'))

def test_attempted_without_data_ticket_blocks_re_enqueue(self):
    domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['appple'],
                                           'operationId': str(uuid4())})
    word, = domain.handle(self.transact, 'wordbook', {})['words']
    dictionary.prefetch_one(self.service)                        # 查无结果：不缓存，票据标记已尝试
    self.assertEqual(self.fetch.call_count, 1)
    self.assertIsNone(self.transact(lambda c, s: private_store.get(
        c, s, dictionary.CACHE['core'], word['id'])))
    domain.handle(self.transact, 'wordbook', {})                  # 再开列表
    dictionary.prefetch_one(self.service)
    self.assertEqual(self.fetch.call_count, 1)                    # 不再重查

def test_non_parent_read_enqueues_nothing(self):
    domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['school'],
                                           'operationId': str(uuid4())})
    def admin_transact(fn):
        return self.service.transaction(lambda cur: fn(cur, dict(
            active_context(cur, self.plugin_id, self.a['id']), actorId='admin')))
    domain.handle(admin_transact, 'wordbook', {})                 # admin 的 require_parent 不通过
    dictionary.prefetch_one(self.service)
    self.assertEqual(self.fetch.call_count, 0)                    # 非家长查看不产生票据
```

（测试库用户 `owner`/`member` 都是 `role='parent'` 且有成员关系；`admin` 的 `role='admin'`、`outsider` 无成员关系，两者都过不了 `require_parent`，任选其一做反例。`uuid4` 从 `uuid` 导入，与文件内 `self.invoke` 一致。）

- [ ] **Step 2: 运行确认失败**

Run: `LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_dictionary.DictionaryStorageTests -v`
Expected: 新增三条 FAIL（`fetch.call_count` 断言不符）

- [ ] **Step 3a: 实现 `put_if_absent`**（`private_store.py`）——`put` 的 INSERT 语句换成 `ON CONFLICT DO NOTHING`，无 `RETURNING`，以 `cur.rowcount == 1` 返回 bool；不校验 `expected_revision`。

- [ ] **Step 3b: 实现 `enqueue_missing`**（`dictionary.py`）——复用 `enqueue` 的票据构造（`{k: scope[k] for k in FENCES}` + `actorId`/`version`）；入口先做一次 `require_parent` 同款 SELECT（不满足静默返回 0），再逐条 `put_if_absent(QUEUE, item['id'], ticket, expires_at=now)`。

- [ ] **Step 3c: `wordbook` 尾部回填**（`domain.py`）——对本次页内 `dict` JOIN 为空的行收集 `{id, version}`，调用 `dictionary.enqueue_missing(cur, scope, items)`（结果忽略）。

- [ ] **Step 3d: 改 `prefetch_one` 收尾**（`dictionary.py`，约 292-330 行）——`detail(...)` 正常返回后在同一 ack 事务里查缓存记录是否存在：存在 → 现有 `DELETE`；不存在 → `UPDATE … SET expires_at=NULL, revision=revision+1, updated_at=now() WHERE … AND expires_at=%s`（沿用租约条件）。异常路径（除保留中的 unavailable）维持 `DELETE`。

- [ ] **Step 3e: 更新打包测试预取断言**（`test_english_packaged.py` 226-246）——回填后 `bat` 也进队列：

- 等待条件 `sum(bool(record) for record in cached) == 2` → `== 3`
- `assertCountEqual(fetch.call_args_list, ['green apple', 'red pencil'])` → `['bat', 'green apple', 'red pencil']`
- `assertIsNone(... CACHE['core'], bat)` → `assertIsNotNone(...)`
- 末尾 `assertEqual(fetch.call_count, 2)` → `3`

- [ ] **Step 4: 运行确认通过**

Run: 同 Step 2；另跑 `LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_packaged tests.backend.test_english_dictionary -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/lele_growth/plugins/private_store.py backend/lele_growth/english_learning/dictionary.py backend/lele_growth/english_learning/domain.py tests/backend/test_english_dictionary.py tests/backend/test_english_packaged.py
git commit -m "feat(english-learning): backfill word list gaps without re-querying misses"
```

---

### Task 4: 前端两列 + 开关 + 自动补齐轮询

**Files:**
- Modify: `plugins/english-learning/frontend/shared.tsx`（`Word` 类型）
- Modify: `plugins/english-learning/frontend/words.tsx`（表格列、开关、轮询）
- Modify: `plugins/english-learning/frontend/words.css`（`.elw-phonetic`、`.elw-gloss`、`.elw-gloss-toggle` 及窄屏规则）
- Test: `tests/browser/english_learning_acceptance.cjs`

**Interfaces:**
- Consumes: Task 2 的 `Word.phonetic: string`、`Word.gloss: string`（`readWordBook` 透传，无需改）。
- Produces:
  - 表格列序：复选框 | 单词 | 音标 | 中文翻译（可隐藏） | 会读 | 会写 | 打印次数 | 操作。`th`/`td` 文本：`音标`、`中文翻译`；单元格类名 `.elw-phonetic`、`.elw-gloss`。
  - 开关：工具栏内（`.elw-actions` 之前）`<Switch aria-label="显示中文翻译">` + 可见文案「显示中文翻译」，容器类 `.elw-gloss-toggle`。状态 `useState(() => localStorage.getItem('english-learning:show-translation') !== '0')`，变更时写回 `'1'`/`'0'`。关闭时表头与单元格整列不渲染。
  - 轮询：`Words` 内 `useEffect`，5 秒间隔；每拍在 `document.hidden` 或 `context.signal.aborted` 时跳过；所有行 `phonetic` 与 `gloss` 均非空、或累计 60 拍时 `clearInterval`；否则 `void refresh()`。字数列表以 ref 镜像读取，避免 effect 依赖 `words` 导致计时器重启。

- [ ] **Step 1: 改验收脚本（先失败）**（`english_learning_acceptance.cjs`）

- 行 185 附近：`assert.equal(await app.getByRole("switch").count(), 8)` → `9`。
- 行 180 附近补断言（默认显示）：
  `assert.ok(await app.getByRole("columnheader", { name: "音标", exact: true }).isVisible())`
  `assert.ok(await app.getByRole("columnheader", { name: "中文翻译", exact: true }).isVisible())`
  随后 `await app.getByRole("switch", { name: "显示中文翻译" }).click()`，断言 `getByRole("columnheader", { name: "中文翻译", exact: true }).count() === 0` 且 `app.locator(".elw-gloss").count() === 0`；再点回，断言恢复可见。
- 行 260、行 810 的 `routes.slice(...)` 比较前加 `.filter((route) => route !== "wordbook")`（轮询会新增 `wordbook` 请求，窗口断言只看被测端点）。
- 行 199-200 `wordGap`：运行后若失败，优先收窄 `.elw-phonetic`/`.elw-gloss` 列宽；布局无误仍失败时把上界从 `0.45` 调到 `0.6` 并保留消息。

- [ ] **Step 2: 重新打包并跑验收确认失败**

Run: `node scripts/build_plugin.mjs english-learning && .venv/bin/python scripts/package_plugin.py --plugin english-learning --allow-dirty && LELE_TEST_CONFIG=data/testing/backend/config.json ENGLISH_LEARNING_PACKAGE=output/plugin-releases/english-learning/1.0.52/english-learning-1.0.52-dirty.tar.gz ENGLISH_LEARNING_BROWSER=1 PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_packaged`
Expected: 验收 FAIL（columnheader `音标` 不存在、switch 计数 8≠9）

- [ ] **Step 3: 实现前端**

- `shared.tsx`：`Word` 增加 `phonetic: string`、`gloss: string`。
- `words.tsx`：表头 `<th scope="col">音标</th>`（`elw-phonetic` 列）与条件渲染的 `<th>中文翻译</th>`；行单元格渲染 `word.phonetic`（`lang="en"`）与 `word.gloss`；工具栏开关与 `showGloss` 状态；轮询 effect。
- `words.css`：`.elw-phonetic`（`color: var(--elw-dim); white-space: nowrap` 窄屏放开换行）、`.elw-gloss`（正常色、允许换行）、`.elw-gloss-toggle`（工具栏内对齐）；≤650px 给两列最小宽度，保证 390px 下 `scrollWidth == clientWidth` 不破。

- [ ] **Step 4: 重新打包并跑验收确认通过**

Run: 同 Step 2，Expected: PASS（`English learning acceptance passed …`）

- [ ] **Step 5: Commit**

```bash
git add plugins/english-learning/frontend/shared.tsx plugins/english-learning/frontend/words.tsx plugins/english-learning/frontend/words.css tests/browser/english_learning_acceptance.cjs
git commit -m "feat(english-learning): show phonetic and gloss columns with a translation toggle"
```

---

### Task 5: 端到端数值断言（预填 + 词典验收）

**Files:**
- Modify: `tests/backend/test_english_packaged.py`（词典浏览器段，约 250-275）
- Test: `tests/browser/english_dictionary_acceptance.cjs`（列表段，约 185-195）

**Interfaces:**
- Consumes: Task 2 的字段、Task 4 的列/开关 DOM（`.elw-phonetic`、`.elw-gloss`、`显示中文翻译` switch）。

- [ ] **Step 1: 验收脚本先加断言（失败）**（`english_dictionary_acceptance.cjs`，打开单词书列表后、点开 school 之前）

```js
const rowFor = (name) => app.locator("tbody tr").filter({ has: byButton(name) })
assert.equal(await rowFor("school").locator(".elw-phonetic").textContent(), "/skuːl/")
assert.equal(await rowFor("school").locator(".elw-gloss").textContent(), "n. 学校；学院，系；学业，上课")
assert.match(await rowFor("classroom").locator(".elw-phonetic").textContent(), /ˈklɑːsruːm/)
assert.equal(await rowFor("classroom").locator(".elw-gloss").textContent(), "n. 教室，课堂（教学环境）")
assert.equal(await rowFor("appple").locator(".elw-phonetic").textContent(), "")
await app.getByRole("switch", { name: "显示中文翻译" }).click()
assert.equal(await app.locator(".elw-gloss").count(), 0)
await app.getByRole("switch", { name: "显示中文翻译" }).click()
```

（classroom 行来自旧格式缓存——覆盖 Review Focus 4 的读侧派生。）

- [ ] **Step 2: 打包测试里预填缓存**（`test_english_packaged.py` 词典浏览器段）

- 把 classroom 的旧记录写入从 `dictionary._save(...)` 改成 `private_store.put(..., CACHE['core'], classroom['id'], {'version': classroom['version'], 'formatVersion': 2, 'data': old})`——模拟 1.0.53 之前落盘的记录（无 `brief`）。
- 在 `serve(parent, …)` 之前、`_fetch` 补丁作用域内预取消费队列：`for _ in range(24): dictionary.prefetch_one(self.service)`（样本词约 16 个，`appple` 消耗一次后标记已尝试）。

- [ ] **Step 3: 重新打包并跑两套验收确认通过**

Run: `node scripts/build_plugin.mjs english-learning && .venv/bin/python scripts/package_plugin.py --plugin english-learning --allow-dirty && LELE_TEST_CONFIG=data/testing/backend/config.json ENGLISH_LEARNING_PACKAGE=output/plugin-releases/english-learning/1.0.52/english-learning-1.0.52-dirty.tar.gz ENGLISH_LEARNING_BROWSER=1 ENGLISH_DICTIONARY_BROWSER=1 PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_packaged`
Expected: PASS（先 Step 1 时 FAIL 于列表数值断言；补 Step 2 后 PASS）

- [ ] **Step 4: Commit**

```bash
git add tests/backend/test_english_packaged.py tests/browser/english_dictionary_acceptance.cjs
git commit -m "test(english-learning): cover list phonetic and gloss end to end"
```

---

### Task 6: 版本 1.0.53、文档、全量验证、部署

**Files:**
- Modify: `plugins/english-learning/plugin.json`（`version` → `1.0.53`）
- Modify: `docs/plugins/english-dictionary.md`

- [ ] **Step 1: 改版本与文档**

`plugin.json` 版本改 `1.0.53`。`docs/plugins/english-dictionary.md` 在「中文释义和例句」后补一段：列表两列取自缓存摘要（`brief`）与简洁释义，音标英音优先；旧记录读侧派生；开关 localStorage key 与默认显示；回填仅家长触发；查无结果的词票据标记为已尝试、每次打开详情仍实时查询（无否定缓存）。

- [ ] **Step 2: 打包并全量验证**

Run: `node scripts/build_plugin.mjs english-learning && .venv/bin/python scripts/package_plugin.py --plugin english-learning --allow-dirty && LELE_TEST_CONFIG=data/testing/backend/config.json ENGLISH_LEARNING_PACKAGE=output/plugin-releases/english-learning/1.0.53/english-learning-1.0.53-dirty.tar.gz ENGLISH_LEARNING_BROWSER=1 ENGLISH_DICTIONARY_BROWSER=1 PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_packaged tests.backend.test_english_dictionary tests.backend.test_plugin_manifest`
Expected: 全部 PASS

- [ ] **Step 3: 部署本地开发环境**

Run: `.venv/bin/python scripts/dev.py plugins-deploy output/plugin-releases/english-learning/1.0.53/english-learning-1.0.53-dirty.tar.gz`
Expected: `status: succeeded`，`candidateVersion: 1.0.53`

- [ ] **Step 4: Commit**

```bash
git add plugins/english-learning/plugin.json docs/plugins/english-dictionary.md
git commit -m "chore(english-learning): release 1.0.53 with word list gloss columns"
```
