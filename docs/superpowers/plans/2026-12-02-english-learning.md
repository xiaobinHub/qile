# 英语学习插件实施计划

按已确认的产品方案在开发分支实施。使用宿主页面插件、受限后台任务、儿童私有记录、凭据库和私有 OSS。

- [x] 插件入口与宿主桥接。增加 english-learning 清单、构建入口与限定插件身份、成员资格和任务租约的 Bridge 路由，独立构建插件包。
- [x] 学习数据。逐条保存单词、句子、子任务、字帖和挑战快照。以操作编号避免重复写入，以内容版本阻止旧结果覆盖。
- [x] 后台生成。先生成结构化文本，再按义项和句子生成媒体、题目。保存任务状态及租约，分别连接文本、图像、语音模型。
- [x] OSS。上传校验后的媒体并提交儿童范围内的资源关联，通过鉴权地址读取，验证图片和音频的权限与文件类型。
- [x] 页面。完成首页、列表直接标记、选词打印、五词先学后练、对话练习、生成进度和模型设置。使用 context.api 与通知，随宿主挂起和卸载。
- [x] 验收。运行隔离的后端业务和媒体用例、浏览器插件验收、TypeScript 检查、独立构建和开发制品打包；以真实入口验证安装与运行。

## 本地验收

宿主使用项目的 `requirements.txt`，插件包包含独立的 Python worker 与编译后的前端。以下命令在仓库根目录执行，浏览器验收使用已构建的家长端。

```sh
node_modules/.bin/tsc -p plugins/english-learning/tsconfig.json
.venv/bin/python scripts/package_plugin.py --plugin english-learning --allow-dirty
ENGLISH_LEARNING_PACKAGE=output/plugin-releases/english-learning/1.0.0/english-learning-1.0.0-dirty.tar.gz \
ENGLISH_LEARNING_BROWSER=1 LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend \
.venv/bin/python -m unittest tests.backend.test_english_packaged -v
```

验收使用一次性 PostgreSQL 数据库和 `test-filesystem` 对象存储。通过宿主登记并安装制品，启动隔离的 worker，再经家长端操作。线上联调需要负责人保存支持 OpenAI 兼容协议的文本、图像及语音连接，宿主配置私有 OSS 和插件凭据加密密钥。图片和语音示例均可在「模型设置」中逐项测试。

### 已核对的交互

- 从家长端打开单词书，直接标记和筛选，跨筛选选择词条，预览并下载 A4 字帖。两个页面分别勾选同一份字帖的不同单词，两词均计入纸上练习。重复提交同一次确认只累计一次。
- 单词挑战保留五词快照及题目。退出再进入可从原位置继续，五词全部学完后进入这五个词的测验。词义、配图和符合选词要求的模型题目均可用于练习。
- 录入返回后可直接查看本批次，展开子任务并打开对应词卡或对话卡。对话练习揭晓前收起参考回答。模型设置分别展示文本试例、图片和两种角色语音。
- 当前每个孩子共可收录 2,000 个单词和对话条目。一次可录入 100 条，单份字帖最多可选 100 个单词。家庭负责人配置模型，孩子的其他家庭成员可以使用学习功能。

[首页截图](../../../output/playwright/english-learning/home.png) · [单词书截图](../../../output/playwright/english-learning/word-book.png) · [实际导出的 A4 字帖](../../../output/playwright/english-learning/单词字帖.pdf)

### 回归结果

英语学习、媒体、插件清单与调度等 101 项相关验收通过。五词挑战接入模型题后的复验中，领域、生成和 Chromium 打包验收 39 项通过，WebKit 打包验收亦通过。模型和桶使用隔离替身，纸张输出使用 A4 PDF 检查。

另跑 152 项宿主及既有插件回归时，美森的 `test_stopped_notification_batches_get_new_scheduler_occurrences_until_drained` 和 `test_transient_notification_claim_failure_after_stop_recovers_on_new_occurrence` 在整组运行中失败。当前分支与基线 `77f83f1` 单独重跑这两项均通过。基线按共享夹具组合复验 95 项时，第二项再次失败。第一项整组失败的原因尚未确定。
