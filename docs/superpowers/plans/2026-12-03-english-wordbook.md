# 单词书精简实施计划

**目标**　打开英语学习插件即可批量录入、标记单词与选词生成字帖。

**实现**　使用新的单词书接口读取旧词条和标记，批量保存仍按孩子隔离并去重。新词条直接保存，后台调度由新版本清单关闭。字帖继续在浏览器中排版，保留 A4 预览、打印和 PDF 下载。

- [x] 在 `backend/lele_growth/english_learning/domain.py` 增加单词书查询、录入和标记动作。用 `wordbook` 分页读取 `english-item` 中的单词，投影出编号、单词和标记。录入走原来的规范化、去重、限额和幂等事务，创建的记录使用空任务清单。
- [x] 将 `plugins/english-learning/backend/english_learning_plugin.py` 的可访问接口限定为单词书查询、录入、标记。调整 `plugins/english-learning/plugin.json` 为 1.0.3，任务清单为空，保留数据结构版本。
- [x] 让 `frontend/app.tsx` 直接显示单词列表。保留英文搜索和标记筛选，勾选只改变本次字帖选择。沿用 `word-sheet.ts` 排版，把打印预览简化为默认 A4 排版和打印／下载操作。
- [x] 通过实体应用入口执行 `tests/backend/test_english_packaged.py`。核对已有词条保留、批量去重、新录入无生成任务、标记持久化、跨筛选选择和实际导出的 A4 PDF。构建插件包并在本地 `lele_dev` 升级后复查当前孩子的单词书。

隔离验收覆盖 Chromium 和 iPad 尺寸的 WebKit。实际导出文件为 A4，内容只包含所选词。升级时复用已有私有记录，保留对话、模型配置和历史字帖数据。
