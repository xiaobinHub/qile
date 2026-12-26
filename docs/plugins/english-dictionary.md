# 英语学习的单词详情

英语学习从 1.0.42 起需要平台 API 1.15 和前端 API 1.1。先更新家长端、管理端和插件运行服务，确认各自的 `platformMinor` 至少为 15，然后安装插件包并刷新家长端。无需数据库迁移。回滚时先恢复旧插件，再回滚宿主。1.0.42 之前的插件沿用原来的录入和学习操作，不会自动向有道发送词条。

## 数据路径

- 单词和学习状态仍保存在原有的 `english-item`。只有本次新增或修改拼写的单词会在保存事务中生成 `english-dict-queue` 待办。后台每轮最多领取一个，领取租约为 30 秒，运行服务意外退出后可重新领取。重复录入、修改掌握情况、打印和句子操作不查词。历史单词首次打开时补全。
- 详情页向插件提交 `POST wordbook-detail`，只接受 `id`、`version` 和 `section`。宿主从当前儿童的记录中读取真实拼写。取词前和结果返回前分别校验插件安装状态、版本、家长权限和单词修订。请求有道期间释放数据库事务。
- `core` 一次查询常用释义、完整释义、发音、例句和词形短语。首次打开更多用法时另取 `more`。结果按儿童、插件、单词和分区持久保存在 PostgreSQL 的 `lele.plugin_private_records`，集合为 `english-dict-core`、`english-dict-more`，不设置过期时间。超过单条记录大小的结果在同一事务中分片。改词或删除时清除关联数据。读取失败、上游异常、未命中和拼写建议不会覆盖有效结果。
- 英美发音仅保留已核对的单词、口音和音标参数。点击播放时，页面直接请求有道 `/dictvoice`。例句有发音引用时，点击会发送对应英文句子。插件不存储音频文件。
- 家长端仅在媒体策略中增加 `https://dict.youdao.com/dictvoice`。网页查词由宿主向固定的 `https://dict.youdao.com/jsonapi` 发送英文查询和分区参数。无须百度密钥、网页账号、抓包凭据或签名请求。请求不携带儿童身份、学习进度或单词书列表。

## 词头和分义发音

从 1.0.43 起，单词下方按英、美各显示一组音标和一个播放按钮。词头优先使用有道的 `ukphone`、`usphone` 和对应的发音引用，单独保存在 `headwordPhones`。播放时只传 `audio` 和 `type`，英音为 1，美音为 2。指定 `phonetic` 会选中另一段录音。旧记录从同一口音的 `phones` 依次合并音标，复用已验证的单词和口音参数，无需重查。

各读法的 `phones` 和释义关联 `readings` 保留原有索引。从 1.0.48 起，`orange`、`classroom` 等同义读音变体以及无法确定对应义项的读音只在词头按英美口音合并展示。释义区仅展示 `readings` 已关联的读音，如 `record` 的名词和动词、`bass` 的低音和鲈鱼。点击分义发音时带上该音标的 `phonetic`。已校对的规则见 `youdao.reading_groups`。

## 中文释义和例句

从 1.0.50 起按词性展示常用释义，每个词性一行。从 1.0.51 起固定展示在词头音标下方，切换标签页时保持可见。`commonMeanings` 优先使用有道 `individual.trs` 中与词头精确匹配的分级学习释义，`commonSource` 记为 `individual`。该字段不代表词频排名。缺少分级释义时，从原摘要或完整释义中选取至多三个词性的首个义项，来源记为 `fallback`。两种结果均可长期复用。

先按原始索引匹配分义发音，再将读音随义项一起显示。只有带对应例句的义项才进入「释义与例句」，没有此类义项时隐藏整个模块。未展示的中文义项按词性归入末尾的「其他释义」。「双语例句」仍保留词条的全部例句。

## 缓存兼容性

单词修订号 `version` 和分区格式号 `formatVersion` 分别校验。未标记格式的记录按第 1 版读取。当前 `core` 为第 2 版，`more` 仍为第 1 版。只有存储格式发生不兼容变更时才提高对应分区的 `CACHE_FORMAT`。插件升级不会触发全量刷新。

读取时，修订号、格式号和必要字段均有效就直接返回，不请求有道，也不重写记录。缺失或不兼容时只重新查询当前单词的相应分区。可读的第 1 版 `core` 升级时仅合入常用释义和来源，保留原发音、例句及其关联。若升级暂时失败，保留可读的旧记录，用原有内容临时生成简释。运行进程对该词条分区暂停重试 60 秒，之后再访问时可重试。

## 服务异常

普通网页接口存在变动风险。单次请求超时至多 3 秒，交互等待预算 6 秒。网络错误和 5xx 最多重试一次。429 按 Retry-After 暂停，连续三次响应格式异常暂停一分钟。401、403 或业务码 40 会暂停该运行进程的上游请求，已入库的词条仍可读。核实服务恢复并检查接口兼容性后再重启插件运行服务。查询失败时可在详情页重试或打开有道原词条。

插件运行服务支持两个可选环境变量。默认录入后自动补全并长期保存。若只允许即时查询，可设置 `LELE_YOUDAO_LIVE_ONLY=1`，此时跳过读写词典库和自动补全。设置 `LELE_YOUDAO_DISABLED=1` 可停止在线查词，仍可通过原词条链接访问有道。切换开关不删除原有数据。对外发布前需确认有道网页内容的自动访问、展示、音频使用和长期留存范围。

## 验收

使用本机独立的开发测试库设置 `LELE_TEST_CONFIG`，库名以 `lele_test` 开头。构建后将 `ENGLISH_LEARNING_PACKAGE` 指向新插件归档。

```sh
node_modules/.bin/tsc -p plugins/english-learning/tsconfig.json --noEmit
npm run plugin:build -- english-learning
.venv/bin/python scripts/package_plugin.py --plugin english-learning --allow-dirty
PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_english_dictionary -v
PYTHONPATH=backend ENGLISH_LEARNING_BROWSER=1 .venv/bin/python -m unittest tests.backend.test_english_packaged -v
```

安装包验收默认使用合成词典数据和静音音频。可用 `TOUCH_BROWSER=webkit` 验证触控布局，使用 `ENGLISH_DICTIONARY_BROWSER=1` 单独运行词典浏览器测试。显式设置 `ENGLISH_DICTIONARY_LIVE=1` 后才会用固定示例词联网复核查词和音频。
