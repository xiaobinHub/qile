# 知书达里手填 OpenID 登录方案

登录页保留读者证号、密码、图片验证码和 OpenID。用户填写这张读者证在馆方小程序使用的 OpenID，已有值可以预填和修改。首次登录、再次登录和修改输入都走同一条馆方登录流程。登录是否成功以馆方签发正式 Token 为准。修改预填值只改变本次登录参数，微信换绑由用户在馆方授权流程中办理。

## 修改依据

省略 OpenID 的测试取得了可用于部分查询的 Token，但馆方读者资料中的 `openId` 和 `fsOpenId` 均显示“已解绑”。随后用户在官方小程序确认登录绑定已失效。因此撤回上一版允许省略 OpenID 换票的建议。现有记录能确认测试后的状态，具体哪次调用改变了绑定尚未定位。

原后台续期只提交证号和读者编号。新版复用有效会话，取消定时任务和业务触发的后台换票，到期后由用户重新登录。[登录表单](../../../plugins/zhishudali/frontend/account.tsx) [馆方客户端](../../../plugins/zhishudali/backend/zhishudali/upstream/client.py)

## 登录流程

```mermaid
flowchart TD
    A["填写读者证号、密码、验证码和 OpenID"] --> B["馆方验证证号、密码和验证码"]
    B -->|成功| C["使用本次表单 OpenID 按馆方流程换取正式 Token"]
    B -->|拒绝| E["显示馆方返回的原因"]
    C -->|签发正式 Token| D["保存本次会话，优先使用馆方返回的 OpenID"]
    C -->|拒绝| E
    C -->|馆方要求微信授权| F["按馆方指引在官方渠道完成授权"]
```

1. 表单始终显示 OpenID。旧值只用于预填，提交以用户当次输入为准。首次使用无需运维预登记，刷新验证码保留用户已编辑的值。[登录表单](../../../plugins/zhishudali/frontend/account.tsx)
2. `POST /reader/login` 验证证号、密码和验证码。成功后，插件用临时 Token、馆方读者档案和本次输入的 OpenID 调用 `POST /reader/insertOrQuery`。取消项目按历史 OpenID 是否相等选择登录路径的逻辑，也取消登录前后专为判断登录资格发起的 `queryByOpenid` 查询。临时 Token 缺少 OpenID 时同样使用本次登录流程。[登录适配器](../../../plugins/zhishudali/backend/zhishudali/upstream/client.py)
3. 收到馆方正式 Token 后，按本次馆方回包保存当前读者的会话。馆方返回 OpenID 时采用该值，即使与表单或旧记录不同。馆方未回传该字段时，用户的输入可供预填。界面在馆方明确报告绑定状态时展示相应状态。正式 Token 和读者凭据由服务端保管。[宿主会话](../../../backend/lele_growth/plugins/library_sessions.py)
4. 馆方拒绝时，显示对应环节的错误。仅当馆方明确要求微信授权时才引导用户到官方渠道处理。网络中断或回包缺少正式 Token 时提示登录未完成，保留先前有效的本地连接。宿主按当前儿童与操作者的权限保存会话，订单回执仍归属于产生它的读者。[宿主会话](../../../backend/lele_growth/plugins/library_sessions.py) [回执归属](../../../backend/lele_growth/plugins/external_operations.py)

## 续期与业务请求

| 场景 | 处理方式 |
| --- | --- |
| 会话有效期 | 复用正式 Token。到期或馆方拒绝当前 Token 时提示重新登录。 |
| 书库、找书、借书车、收藏、地址、优惠券、订单及物流 | 从当前儿童的服务端会话取馆方 Token，各接口按需使用 `readerId`、`readerNo`、证号、读者类型或已核对的运单引用。用户在登录时填写一次即可。 |
| 读者资料、加入借书车、结算 | 在具体业务确实需要资料或借阅状态时，使用当前读者的正式会话，按馆方要求查询。馆方账户限制显示在对应操作。下单继续核对地址、馆藏与免邮券，并按原回执处理结果。 |

业务调用见[业务视图](../../../plugins/zhishudali/backend/zhishudali/upstream/view.py)和[结算](../../../plugins/zhishudali/backend/zhishudali/checkout.py)。

## 验收

- [x] 用模拟馆方响应覆盖首次登录、沿用预填值和编辑 OpenID。三者使用同一登录调用序列，登录过程中的绑定预查与事后复查调用数均为零，独立业务所需的资料查询仍可正常执行。
- [x] 分别模拟馆方签发正式 Token、拒绝登录、要求微信授权，以及请求中断。成功时采用馆方返回的读者身份和 OpenID，失败时保留原会话。使用独立读者验证预填值、会话和订单回执隔离。
- [x] 检查登录换票请求和正式会话的业务调用。验证临近到期时复用现有 Token，失效时提示重新登录。需要 OpenID 的业务使用馆方返回的值。
- [ ] 用馆方支持的测试账号记录操作前后的绑定，并在官方小程序重新进入同一张读者证。客户端回包、插件可用性和小程序原有绑定都纳入验收。[上游契约测试](../../../tests/backend/test_zhishudali_upstream.py) [宿主集成测试](../../../tests/backend/test_zhishudali_runtime.py) [浏览器验收](../../../tests/browser/zhishudali_acceptance.cjs)
