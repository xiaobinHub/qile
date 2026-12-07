import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react"
import { LogOut, RefreshCw, UserRound } from "lucide-react"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@shared/components/ui/field"
import { Input } from "@shared/components/ui/input"
import { errorText, RequestError, type LibraryApi } from "./api"
import type { Captcha, SessionStatus } from "./types"
import { Button, imageSource, Notice, Overlay, Retry } from "./ui"

export function LibraryAccount(
  props: {
    api: LibraryApi
    active: boolean
    session: SessionStatus
    statusError?: string
    refreshStatus: () => void
    onUpdate: (session: SessionStatus) => void
  } & ({ display: "page" } | { display: "dialog"; returnFocus: HTMLElement; onClose: () => void }),
) {
  const { active, api, refreshStatus, session, statusError, onUpdate } = props
  const { bindingRevision, canManageConnection } = session
  const loginPage = props.display === "page"
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [openid, setOpenid] = useState("")
  const [code, setCode] = useState("")
  const [challenge, setChallenge] = useState<Captcha>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState<"captcha" | "login" | "disconnect">()
  const lock = useRef(false)
  const autoLoaded = useRef(false)
  const openidEdited = useRef(false)
  const id = useId()
  const enteredOpenid = openid.trim()
  const image = imageSource(challenge?.image)
  const canSubmit =
    canManageConnection && challenge && image && username.trim() && password && code.trim() && enteredOpenid
  const inputsDisabled = !active || !canManageConnection || busy === "login"

  const fetchCaptcha = useCallback(async () => {
    if (!active || !canManageConnection || lock.current) return
    lock.current = true
    setBusy("captcha")
    setChallenge(undefined)
    setCode("")
    setError("")
    try {
      const { openid: savedOpenid, ...next } = await api.post<Captcha>("auth/captcha", { bindingRevision })
      if (!openidEdited.current && savedOpenid) setOpenid(savedOpenid)
      if (!imageSource(next.image)) {
        setError("验证码图片无法显示，请刷新验证码。")
        return
      }
      setChallenge(next)
    } catch (cause) {
      setError(errorText(cause))
      if (
        cause instanceof RequestError &&
        ["BINDING_CHANGED", "OWNER_REQUIRED"].includes(cause.code)
      )
        refreshStatus()
    } finally {
      lock.current = false
      setBusy(undefined)
    }
  }, [active, api, bindingRevision, canManageConnection, refreshStatus])

  useEffect(() => {
    if (!active || !loginPage || !canManageConnection || autoLoaded.current) return
    autoLoaded.current = true
    void fetchCaptcha()
  }, [active, canManageConnection, fetchCaptcha, loginPage])

  async function changeConnection(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (!active || !canManageConnection || lock.current || (loginPage && !canSubmit)) return
    lock.current = true
    setBusy(loginPage ? "login" : "disconnect")
    setError("")
    setPassword("")
    try {
      const next = await api.post<SessionStatus>(
        loginPage ? "auth/login" : "auth/disconnect",
        loginPage
          ? {
              bindingRevision,
              challengeId: challenge?.challengeId,
              username: username.trim(),
              password,
              code: code.trim(),
              openid: enteredOpenid,
            }
          : { bindingRevision },
      )
      setOpenid("")
      onUpdate(next)
    } catch (cause) {
      setError(errorText(cause))
      setChallenge(undefined)
      setCode("")
      if (
        cause instanceof RequestError &&
        (cause.transport || ["BINDING_CHANGED", "OWNER_REQUIRED"].includes(cause.code))
      )
        refreshStatus()
    } finally {
      lock.current = false
      setBusy(undefined)
    }
  }

  const connectionNotice = !canManageConnection ? (
    <Notice>请儿童负责人登录读者证。登录后，家人可共享使用。</Notice>
  ) : null

  const form = loginPage ? (
    <form
      id={id}
      aria-label="佛山图书馆登录"
      aria-busy={Boolean(busy)}
      onSubmit={changeConnection}
      autoComplete="off"
    >
      <FieldGroup className="zsd-form-fields">
        <Field>
          <FieldLabel htmlFor={id + "-username"}>读者证号</FieldLabel>
          <Input
            id={id + "-username"}
            required
            maxLength={50}
            value={username}
            placeholder="请输入读者证号"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={inputsDisabled}
            onChange={(event) => setUsername(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={id + "-password"}>密码</FieldLabel>
          <Input
            id={id + "-password"}
            type="password"
            required
            maxLength={256}
            value={password}
            placeholder="请输入密码"
            autoComplete="off"
            disabled={inputsDisabled}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={id + "-openid"}>OpenID</FieldLabel>
          <Input
            id={id + "-openid"}
            aria-describedby={id + "-openid-help"}
            required
            maxLength={80}
            value={openid}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={inputsDisabled}
            onChange={(event) => {
              openidEdited.current = true
              setOpenid(event.target.value)
            }}
          />
          <FieldDescription id={id + "-openid-help"}>
            填写此读者证在佛山图书馆官方小程序绑定的 OpenID。
          </FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor={id + "-captcha"}>图片验证码</FieldLabel>
          <div className="zsd-captcha">
            <Input
              id={id + "-captcha"}
              required
              maxLength={12}
              value={code}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={inputsDisabled}
              onChange={(event) => setCode(event.target.value)}
            />
            {image && (
              <img
                src={image}
                alt="图书馆图片验证码"
                onError={() => {
                  setChallenge(undefined)
                  setError("验证码图片无法显示，请刷新验证码。")
                }}
              />
            )}
            <Button
              variant="ghost"
              size="icon"
              aria-label="刷新验证码"
              title="刷新验证码"
              disabled={!active || !canManageConnection || Boolean(busy)}
              onClick={() => void fetchCaptcha()}
            >
              <RefreshCw
                aria-hidden="true"
                className={busy === "captcha" ? "motion-safe:animate-spin" : undefined}
              />
            </Button>
          </div>
        </Field>
      </FieldGroup>
    </form>
  ) : null
  const statusNotice = statusError && <Retry message={statusError} onRetry={refreshStatus} />
  const errorNotice = error && <Notice error>{error}</Notice>

  if (props.display === "page") {
    return (
      <section className="zsd-scroll zsd-login" aria-labelledby={id + "-title"}>
        <div className="zsd-login-panel">
          <h2 id={id + "-title"}>登录佛山图书馆</h2>
          {session.status === "reconnect_required" && (
            <p className="zsd-muted zsd-login-caption">登录状态已失效，请重新登录。</p>
          )}
          {statusNotice}
          {connectionNotice}
          {form}
          {errorNotice}
          <Button type="submit" form={id} disabled={!active || Boolean(busy) || !canSubmit}>
            {busy === "login" ? "正在登录…" : "登录"}
          </Button>
        </div>
      </section>
    )
  }

  return (
    <Overlay
      title="图书馆账号"
      className="zsd-account-dialog"
      onClose={props.onClose}
      returnFocus={props.returnFocus}
      busy={busy === "disconnect"}
      actions={
        canManageConnection && session.status !== "unbound" ? (
          <Button
            variant="outline"
            disabled={!active || Boolean(busy)}
            onClick={() => void changeConnection()}
          >
            <LogOut aria-hidden="true" data-icon="inline-start" />
            {busy === "disconnect" ? "正在退出…" : "退出登录"}
          </Button>
        ) : undefined
      }
    >
      {statusNotice}
      <div className="zsd-account-state">
        <UserRound aria-hidden="true" />
        <div className="zsd-account-identity">
          <h3>佛山图书馆读者证</h3>
          {session.maskedAccount && <p className="zsd-muted tabular-nums">{session.maskedAccount}</p>}
        </div>
      </div>
      {connectionNotice}
      {session.wechatUnbound && <Notice>图书馆显示该读者证的微信绑定已解除。</Notice>}
      {errorNotice}
    </Overlay>
  )
}
