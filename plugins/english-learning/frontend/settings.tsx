import { useEffect, useRef, useState } from "react"
import { ChevronLeft } from "lucide-react"
import { invoke, LearningRequestError, operationId, type Context, type Item } from "./shared"
import "./learning-feature.css"
import "./model-settings.css"

const labels = { general: "通用", text: "文本", image: "图像", speech: "语音" } as const
type Kind = keyof typeof labels
const kinds = Object.keys(labels) as Kind[]
type Options = {
  baseUrl: string
  model: string
  hasKey: boolean
  inherit?: boolean
  style?: string
  ratio?: string
  voiceA?: string
  voiceB?: string
  accent?: string
  speed?: number
}
type Config = Record<Kind, Options>
type Snapshot = { config: Config; revision: number }
type Secrets = Partial<Record<Kind, string>>
type TestResult = { message?: string } & (
  | { kind: "general"; preview: { message: string } }
  | { kind: "text"; preview: { senses: NonNullable<Item["content"]["senses"]> } }
  | { kind: "image"; preview: { imageUrl: string } }
  | { kind: "speech"; preview: { audioUrls: string[] } }
)

function hasPreview(result: TestResult | null, kind: Kind) {
  if (!result?.preview || result.kind !== kind) return false
  switch (result.kind) {
    case "general":
      return !!result.preview.message
    case "text":
      return !!result.preview.senses?.length
    case "image":
      return !!result.preview.imageUrl
    case "speech":
      return !!result.preview.audioUrls?.length
  }
}

function publicSnapshot(data: Snapshot): Snapshot {
  if (!Number.isInteger(data?.revision)) throw Error("模型设置版本无效。")
  // Only retain public fields, even if a malformed response includes additional properties.
  const config = {} as Config
  for (const kind of kinds) {
    const s = data.config[kind]
    if (!s || typeof s !== "object") throw Error("模型设置无效。")
    config[kind] = { baseUrl: s.baseUrl ?? "", model: s.model ?? "", hasKey: s.hasKey === true }
    if (kind !== "general") config[kind].inherit = s.inherit !== false
    if (kind === "image")
      Object.assign(config.image, { style: s.style ?? "", ratio: s.ratio ?? "1:1" })
    if (kind === "speech")
      Object.assign(config.speech, {
        voiceA: s.voiceA ?? "",
        voiceB: s.voiceB ?? "",
        accent: s.accent ?? "American English",
        speed: s.speed ?? 1,
      })
  }
  return { config, revision: data.revision }
}

function changedSections(base: Config, draft: Config, secrets: Secrets) {
  const patch: Partial<Record<Kind, Record<string, unknown>>> = {}
  for (const k of kinds) {
    const changes: Record<string, unknown> = {}
    for (const field of Object.keys(draft[k]) as (keyof Options)[]) {
      if (field !== "hasKey" && draft[k][field] !== base[k][field]) changes[field] = draft[k][field]
    }
    if (secrets[k] !== undefined) changes.apiKey = secrets[k]
    if (Object.keys(changes).length) patch[k] = changes
  }
  return patch
}

function TestPreview({ result }: { result: TestResult }) {
  return (
    <section className="els-preview" aria-label="测试结果" aria-live="polite">
      <h2>{labels[result.kind]}测试结果</h2>
      {result.message && <p>{result.message}</p>}
      {result.kind === "general" && <p>{result.preview.message}</p>}
      {result.kind === "text" &&
        result.preview.senses.map((sense, i) => (
          <div className="els-sense" key={i}>
            <strong>
              {sense.pos} {sense.zh}
            </strong>
            <p lang="en">{sense.example}</p>
            <small>{sense.translation}</small>
          </div>
        ))}
      {result.kind === "image" && (
        <img alt="图像模型测试生成的红铅笔" src={result.preview.imageUrl} />
      )}
      {result.kind === "speech" &&
        result.preview.audioUrls.map((url, i) => (
          <label key={i} className="el-stack">
            角色 {i === 0 ? "A" : "B"} 试听
            <audio controls preload="none" src={url} />
          </label>
        ))}
    </section>
  )
}

export function Settings({ context, home }: { context: Context; home: () => void }) {
  return <SettingsForm key={context.child.id} context={context} home={home} />
}
function SettingsForm({ context, home }: { context: Context; home: () => void }) {
  const [kind, setKind] = useState<Kind>("general")
  const [base, setBase] = useState<Snapshot | null>(null)
  const [draft, setDraft] = useState<Config | null>(null)
  const [secrets, setSecrets] = useState<Secrets>({})
  const [loadIndex, setLoadIndex] = useState(0)
  const [busy, setBusy] = useState<"" | "load" | "save" | "test">("load")
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState("")
  const [testResults, setTestResults] = useState<Partial<Record<Kind, TestResult>>>({})
  const [leaving, setLeaving] = useState(false)
  const locked = useRef(false)
  const attempt = useRef<{
    id: string
    action: string
    kind: Kind
    draft: Config
    secrets: Secrets
  } | null>(null)
  const alive = useRef(false)
  const previewArea = useRef<HTMLDivElement>(null)

  function accept(snapshot: Snapshot) {
    attempt.current = null
    setBase(snapshot)
    setDraft(snapshot.config)
    setSecrets({})
    setConflict(false)
    setTestResults({})
  }
  useEffect(() => {
    let active = true
    alive.current = true
    setBusy("load")
    setError("")
    void invoke<Snapshot>(context, "settings")
      .then((data) => {
        if (active && !context.signal.aborted) accept(publicSnapshot(data))
      })
      .catch(() => {
        if (active && !context.signal.aborted)
          setError("无法读取模型设置，请确认当前账号有配置权限后重试。")
      })
      .finally(() => {
        if (active) setBusy("")
      })
    return () => {
      active = false
      alive.current = false
    }
  }, [context, loadIndex])
  useEffect(() => {
    const stop = () => previewArea.current?.querySelectorAll("audio").forEach((a) => a.pause())
    const hidden = () => {
      if (document.hidden) stop()
    }
    const off = context.onVisibility((active) => {
      if (!active) stop()
    })
    context.signal.addEventListener("abort", stop)
    document.addEventListener("visibilitychange", hidden)
    return () => {
      off()
      context.signal.removeEventListener("abort", stop)
      document.removeEventListener("visibilitychange", hidden)
      stop()
    }
  }, [context])

  const dirty = !!(
    base &&
    draft &&
    Object.keys(changedSections(base.config, draft, secrets)).length
  )
  function update(field: keyof Options, value: string | number | boolean) {
    setDraft((prev) => prev && { ...prev, [kind]: { ...prev[kind], [field]: value } })
    setError("")
  }
  async function run(action: "save" | "test") {
    if (locked.current || busy || !base || !draft || conflict || context.signal.aborted) return
    if (action === "test" && dirty) return
    locked.current = true
    setBusy(action)
    setError("")
    setLeaving(false)
    try {
      const old = attempt.current
      const id =
        old &&
        old.action === action &&
        (action === "save" || old.kind === kind) &&
        old.draft === draft &&
        old.secrets === secrets
          ? old.id
          : operationId()
      attempt.current = { id, action, kind, draft, secrets }
      if (action === "save") {
        if (
          draft.speech.speed === undefined ||
          !Number.isFinite(draft.speech.speed) ||
          draft.speech.speed < 0.25 ||
          draft.speech.speed > 4
        ) {
          setKind("speech")
          setError("请填写 0.25 至 4 之间的语速倍数。")
          return
        }
        const config = changedSections(base.config, draft, secrets)
        if (!Object.keys(config).length) return
        const saved = await invoke<Snapshot>(context, "settings-save", {
          config,
          expectedRevision: base.revision,
          operationId: id,
        })
        if (!alive.current || context.signal.aborted) return
        accept(publicSnapshot(saved))
        context.notify("模型设置已保存。")
      } else {
        setTestResults((prev) => ({ ...prev, [kind]: undefined }))
        const result = await invoke<TestResult>(context, "settings-test", { kind, operationId: id })
        attempt.current = null
        if (!hasPreview(result, kind)) throw Error("模型预览数据不完整。")
        if (alive.current && !context.signal.aborted)
          setTestResults((prev) => ({ ...prev, [kind]: result }))
      }
    } catch (e) {
      if (!alive.current || context.signal.aborted) return
      const info = e as { message?: string; code?: string; status?: number }
      const ownerRequired =
        info?.status === 403 || /OWNER_REQUIRED|仅负责人/.test(`${info?.code} ${info?.message}`)
      if (ownerRequired) {
        attempt.current = null
        setSecrets({})
        setBase(null)
        setDraft(null)
        setTestResults({})
        setError("仅当前孩子的负责人可以配置模型。")
      } else if (
        (info?.status === 409 && action === "save") ||
        /revision_conflict|配置已改变|版本冲突|已更新|冲突/i.test(`${info?.code} ${info?.message}`)
      ) {
        setConflict(true)
        setError("其他家长已更新配置。载入最新设置后，请重新填写要修改的项目。")
      } else if (info?.message === "模型预览数据不完整。") {
        setError(info.message)
      } else if (
        e instanceof LearningRequestError &&
        (e.code?.startsWith("english_provider_") || e.code === "english_unconfigured")
      ) {
        setError(e.message)
      } else {
        setError(
          action === "save"
            ? "保存失败，请核对接口地址、密钥与模型配置后重试。"
            : "测试失败，请核对已保存的接口地址、模型与密钥后重试。",
        )
      }
    } finally {
      locked.current = false
      if (alive.current) setBusy("")
    }
  }

  const section = draft?.[kind]
  function textField(
    label: string,
    field: "baseUrl" | "model" | "style" | "voiceA" | "voiceB",
    placeholder = "",
  ) {
    return (
      <label className="els-field">
        <span>{label}</span>
        <input
          type={field === "baseUrl" ? "url" : "text"}
          maxLength={field === "baseUrl" ? 512 : 160}
          autoCapitalize="none"
          spellCheck={false}
          value={section?.[field] ?? ""}
          placeholder={placeholder}
          onChange={(e) => update(field, e.target.value)}
        />
      </label>
    )
  }
  function reload() {
    setLoadIndex((index) => index + 1)
  }
  return (
    <section className="el-feature els-page">
      <button
        type="button"
        className="el-link el-back"
        disabled={!!busy && busy !== "load"}
        onClick={() => (dirty ? setLeaving(true) : home())}
      >
        <ChevronLeft size={16} />
        英语学习
      </button>
      <h1>模型设置</h1>
      {leaving && (
        <div className="el-notice">
          还有未保存的设置。
          <div className="el-actions">
            <button className="el-secondary" onClick={() => setLeaving(false)}>
              继续编辑
            </button>
            <button className="el-link" onClick={home}>
              放弃修改并返回
            </button>
          </div>
        </div>
      )}
      {busy === "load" && <p role="status">正在读取模型设置…</p>}
      {error && (
        <div className="el-error" role="alert">
          {error}{" "}
          {(!base || conflict || !draft) && (
            <button type="button" className="el-link" disabled={!!busy} onClick={reload}>
              {conflict ? "载入最新设置" : "重新读取"}
            </button>
          )}
        </div>
      )}
      {draft && base && section && (
        <>
          <nav className="el-tabbar" aria-label="模型类型">
            {kinds.map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={kind === k}
                disabled={!!busy}
                onClick={() => {
                  setKind(k)
                  if (!conflict) setError("")
                }}
              >
                {labels[k]}
              </button>
            ))}
          </nav>
          <form
            className="els-form"
            onSubmit={(e) => {
              e.preventDefault()
              void run("save")
            }}
          >
            <fieldset className="el-fields" disabled={!!busy || conflict}>
              {kind !== "general" && (
                <label className="els-field">
                  <span>连接来源</span>
                  <select
                    value={section.inherit ? "general" : "own"}
                    onChange={(e) => update("inherit", e.target.value === "general")}
                  >
                    <option value="general">继承通用连接</option>
                    <option value="own">单独配置</option>
                  </select>
                </label>
              )}
              {(!section.inherit || kind === "general") && (
                <>
                  {textField("接口地址", "baseUrl", "输入 HTTPS 接口地址")}
                  <div className="els-field">
                    <label htmlFor="els-api-key">API 密钥</label>
                    <div>
                      <input
                        id="els-api-key"
                        type="password"
                        autoComplete="new-password"
                        spellCheck={false}
                        maxLength={2048}
                        placeholder={
                          section.hasKey && section.baseUrl === base.config[kind].baseUrl
                            ? "已设置，留空保留原密钥"
                            : "输入 API 密钥"
                        }
                        value={secrets[kind] ?? ""}
                        onChange={(e) => {
                          const value = e.target.value
                          setSecrets((prev) => ({ ...prev, [kind]: value || undefined }))
                        }}
                      />
                      {section.hasKey && section.baseUrl !== base.config[kind].baseUrl && (
                        <small>更换接口地址后，需要为新地址填写密钥。</small>
                      )}
                    </div>
                  </div>
                </>
              )}
              {textField(
                kind === "general" ? "默认文本模型" : `${labels[kind]}模型`,
                "model",
                kind === "text" && section.inherit
                  ? draft.general.model || "使用通用文本模型"
                  : "输入模型名称",
              )}
              {kind === "image" && (
                <>
                  {textField("默认画风", "style")}
                  <label className="els-field">
                    <span>图像比例</span>
                    <select value={section.ratio} onChange={(e) => update("ratio", e.target.value)}>
                      {["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16"].map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              {kind === "speech" && (
                <>
                  {textField("角色 A 音色", "voiceA")}
                  {textField("角色 B 音色", "voiceB")}
                  <label className="els-field">
                    <span>默认口音</span>
                    <select
                      value={section.accent}
                      onChange={(e) => update("accent", e.target.value)}
                    >
                      <option value="American English">美式英语</option>
                      <option value="British English">英式英语</option>
                      {section.accent &&
                        !["American English", "British English"].includes(section.accent) && (
                          <option>{section.accent}</option>
                        )}
                    </select>
                  </label>
                  <label className="els-field">
                    <span>语速倍数</span>
                    <input
                      type="number"
                      min="0.25"
                      max="4"
                      step="any"
                      required
                      value={section.speed ?? ""}
                      onChange={(e) =>
                        setDraft(
                          (prev) =>
                            prev && {
                              ...prev,
                              speech: {
                                ...prev.speech,
                                speed: e.target.value === "" ? undefined : e.target.valueAsNumber,
                              },
                            },
                        )
                      }
                    />
                  </label>
                </>
              )}
              <p className="el-muted els-note">
                {dirty
                  ? "保存修改后即可测试。"
                  : kind === "general"
                    ? "文本、图像和语音可分别配置。"
                    : kind === "text"
                      ? "测试会生成 bat 的义项和例句。"
                      : kind === "image"
                        ? "测试会生成红铅笔的场景图。"
                        : "测试会生成示范语音，可直接试听。"}
              </p>
              <div className="el-actions">
                <button type="submit" className="el-primary" disabled={!dirty}>
                  {busy === "save" ? "保存中…" : "保存"}
                </button>
                <button
                  type="button"
                  className="el-link"
                  disabled={dirty}
                  onClick={() => void run("test")}
                >
                  {busy === "test"
                    ? "测试中…"
                    : kind === "general"
                      ? "测试连接"
                      : `测试${labels[kind]}`}
                </button>
              </div>
            </fieldset>
            <div ref={previewArea}>
              {!dirty && testResults[kind] && (
                <TestPreview key={kind} result={testResults[kind]!} />
              )}
            </div>
          </form>
        </>
      )}
    </section>
  )
}
