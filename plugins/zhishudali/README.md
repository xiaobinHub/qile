# 知书达里

知书达里把佛山图书馆的找书、馆藏、收藏、借书车、免邮借阅、当前借阅、续借、预约还书、订单和物流接入乐乐成长家长端。界面面向 PC 和 iPad 横竖屏。读者证连接由儿童负责人管理，已授权家长可共用该儿童的会话。

## 本地构建与安装

宿主运行服务需支持平台 API 1.13，以便按借阅日期核对回执，并在馆方确认取消后重新预约还书。家长端需支持前端协议 1.1。采用已有的插件 v3 表和插件凭据密钥。

先更新家长端的图片来源白名单，再部署插件。封面使用图书馆返回的已校验 HTTPS 地址，浏览器从图源加载。馆方会话凭据保存在服务端，书目查询复用当前读者的有效会话。

```sh
node_modules/.bin/tsc --noEmit -p plugins/zhishudali/tsconfig.json
.venv/bin/python scripts/package_plugin.py --plugin zhishudali --allow-dirty
```

在本地环境登记构建产物，设置儿童发布范围，由负责人安装并启用。运营环境按[插件独立部署](../../docs/plugins/deployment.md)中的预览和兼容性检查执行。

## 连接图书馆

馆方第 54 版小程序使用 `https://s.fslib.com.cn/net_borrow_backend`。插件在 HTTP 客户端统一添加路径前缀。读者资料、读者状态和当前借阅查询使用会话识别读者，URL 中不再传 OpenID 或证号。

儿童负责人在插件首页使用读者证号、密码、图片验证码和该读者在佛山图书馆官方小程序使用的 OpenID 登录。表单可以修改预填值。馆方签发正式 Token 后，宿主加密保存会话，并优先采用馆方返回的 OpenID。馆方省略 OpenID 时，表单输入仅用于下次预填。有效 Token 可以继续使用，到期后重新登录。

勾选「记住账号和密码」并成功登录后，宿主为当前负责人和孩子加密保存读者证号及馆方登录凭据。下次登录时表单预填证号，密码栏默认遮挡。负责人可点眼睛查看已记住的密码，也可直接填写验证码、输入新密码替换，或取消勾选清除保存内容。

登录流程需要先更新宿主后端，再安装新版插件。迁移已有绑定时，运维也可将原项目已核实的读者和微信对应信息导入指定儿童。导入使用权限为 `0600` 的 JSON 文件，包含 `readerId` 和 `openid` 两个字段。命令默认预览变更，加 `--apply` 后保存。

```sh
.venv/bin/python deploy/zhishudali_binding.py \
  --config /path/to/lele-config.json --child-id CHILD_ID \
  --binding-file /path/to/private-binding.json
```

## 预约还书

在「我的 → 当前借阅」勾选图书，点击「预约还书」，选择寄件地址、收件书库和期望上门时间。使用对应书库的有效免邮券提交后，可在「我的订单 → 还回单」查看。需要支付运费时，请在佛山图书馆官方小程序预约。

馆方取消原还回单后，可从当前借阅重新预约。提交时会核对原订单，只有能确认取消的预约才会放行。寄件地址失效时，需要重新选择地址和上门时段。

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
node --test tests/browser/zhishudali_return_address.mjs
TOUCH_BROWSER=webkit node --test tests/browser/zhishudali_return_address.mjs
plugin_package=$(.venv/bin/python scripts/package_plugin.py --plugin zhishudali --allow-dirty)
node tests/browser/zhishudali_acceptance.cjs "$plugin_package"
```

需要核对馆方验证码服务时，为上面的浏览器命令设置 `LELE_ZHISHUDALI_LIVE_CAPTCHA=1`。它会先在隔离账号的登录页加载并刷新真实验证码，检查两张图片能否显示以及挑战编号是否更新。此步骤只向馆方请求验证码，不提交读者登录信息。默认不访问馆方接口。
