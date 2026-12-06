# 知书达里

知书达里把佛山图书馆的找书、馆藏、收藏、借书车、免邮借阅、订单和物流接入乐乐成长家长端。界面面向 PC 和 iPad 横竖屏。读者证连接由儿童负责人管理，已授权家长可共用该儿童的会话。

## 本地构建与安装

宿主运行服务需支持平台 API 1.5，以便在同一事务中校验借阅确认和登记订单。家长端需支持前端协议 1.1。采用已有的插件 v3 表和插件凭据密钥。

先更新家长端的图片来源白名单，再部署插件。封面使用图书馆返回的已校验 HTTPS 地址，浏览器从图源加载。只读书目查询短时复用已核验的馆方读者身份，馆方会话凭据保存在服务端。

```sh
node_modules/.bin/tsc --noEmit -p plugins/zhishudali/tsconfig.json
.venv/bin/python scripts/package_plugin.py --plugin zhishudali --allow-dirty
```

在本地环境登记构建产物，设置儿童发布范围，由负责人安装并启用。运营环境按[插件独立部署](../../docs/plugins/deployment.md)中的预览和兼容性检查执行。

## 连接图书馆

儿童负责人可直接在插件首页输入读者证号、密码和图书馆图片验证码。已登录后可从「图书馆账号」重新连接或断开。会话由宿主加密保存，后台每分钟检查续期窗口。普通密码只提交给本次登录。

迁移旧项目时，运维将原项目已核实的读者和微信对应信息导入指定儿童。登录服务用这组信息核对图书馆返回的身份。导入使用权限为 `0600` 的 JSON 文件，字段为 `readerId` 和 `openid`。命令默认预览变更，加 `--apply` 后保存。

```sh
.venv/bin/python deploy/zhishudali_binding.py \
  --config /path/to/lele-config.json --child-id CHILD_ID \
  --binding-file /path/to/private-binding.json
```

## 旧回执切换

在同一读者证从旧端切换下单入口前，核对旧端待确认订单和待清理书车。可继续在旧端结清，或由管理员从旧端的订单状态目录预演导入当前读者的剩余回执。身份文件权限为 `0600`，字段为 `readerId`、`readerNo` 和 `cardNo`。先核对输出的导入数量和冲突，再加 `--apply`。重复执行已导入的回执保持原状态。

```sh
.venv/bin/python deploy/zhishudali_receipts.py \
  --config /path/to/lele-config.json --child-id CHILD_ID \
  --source-directory /path/to/legacy-order-state \
  --identity-file /path/to/private-identity.json
```

插件在「我的订单」列出当前读者待核对或待清理的回执。结果待核对时到官方小程序查看订单。已确认成功的回执可在插件重试清理本次选中的书车条目。

## 隔离验收

`LELE_TEST_CONFIG` 指向本机 `lele_test*` 配置。浏览器脚本在独立库安装当前开发包，使用 Chromium 和 WebKit 验证宿主入口及借阅流程，业务响应由测试提供。报告和截图在 `output/zhishudali-qa/`。

```sh
PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_zhishudali_runtime tests.backend.test_zhishudali_member_writes tests.backend.test_zhishudali_upstream
node tests/browser/zhishudali_member_operations.mjs
node tests/browser/zhishudali_acceptance.cjs output/plugin-releases/zhishudali/1.0.59/zhishudali-1.0.59-dirty.tar.gz
```
