import { useEffect, useRef, useState } from "react"
import { Image as ImageIcon, RefreshCw, Square, Volume2 } from "lucide-react"
import { invoke, wordMarkLabel, wordMarks, type Context, type Item } from "./shared"

export type WordAction = (work: () => Promise<void>) => void
type Sense = NonNullable<Item["content"]["senses"]>[number]
const states: Record<string, string> = {
  queued: "排队中",
  running: "生成中",
  saving: "保存中",
  ready: "已完成",
  failed: "失败",
  unconfigured: "待配置",
}
export function markOptions(current?: Item["mark"]) {
  return current === "待练习" ? [...wordMarks, current] : wordMarks
}
export function WordMark({
  item,
  context,
  run,
  busy,
}: {
  item: Item
  context: Context
  run: WordAction
  busy: boolean
}) {
  return (
    <select
      className="elw-mark"
      aria-label={`标记 ${item.source}`}
      data-mark={item.mark}
      value={item.mark}
      disabled={busy}
      onChange={(event) => {
        const mark = event.target.value
        run(async () => {
          await invoke(context, "mark", { id: item.id, mark })
        })
      }}
    >
      {markOptions(item.mark).map((mark) => (
        <option key={mark} value={mark}>
          {wordMarkLabel(mark)}
        </option>
      ))}
    </select>
  )
}

function taskStatus(item: Item, key: string) {
  const task = item.tasks.find((t) => t.key === key)
  return task ? states[task.state] || task.state : "待准备"
}

function WordAudio({ context, item, sense }: { context: Context; item: Item; sense: number }) {
  const audio = useRef<HTMLAudioElement>(null)
  const [active, setActive] = useState("")
  function pronunciation(accent: "uk" | "us", label: string) {
    const field = accent === "uk" ? "ipaUK" : "ipaUS"
    const ipa = item.content.senses?.[sense]?.[field]
    const indexed = `${accent}-${sense}`
    const specific =
      item.media[indexed] ||
      item.tasks.some((t) => t.key === indexed) ||
      (ipa && ipa !== item.content[field])
    return { key: specific ? indexed : accent, label, ipa: ipa || item.content[field] }
  }
  const sounds = [
    pronunciation("uk", "英音"),
    pronunciation("us", "美音"),
    { key: `example-${sense}`, label: "听例句", ipa: "" },
  ]
  useEffect(() => {
    const player = audio.current
    const stop = () => {
      player?.pause()
      setActive("")
    }
    const hidden = () => {
      if (document.hidden) stop()
    }
    const off = context.onVisibility((visible) => {
      if (!visible) stop()
    })
    document.addEventListener("visibilitychange", hidden)
    context.signal.addEventListener("abort", stop)
    return () => {
      off()
      document.removeEventListener("visibilitychange", hidden)
      context.signal.removeEventListener("abort", stop)
      player?.pause()
      player?.removeAttribute("src")
      player?.load()
    }
  }, [context])
  function play(key: string) {
    const player = audio.current
    if (!player || !context.isActive() || context.signal.aborted) return
    player.pause()
    if (active === key) {
      setActive("")
      return
    }
    player.src = item.media[key]
    setActive(key)
    void player.play().catch((error: Error) => {
      if (error.name === "AbortError" || context.signal.aborted || !player.isConnected) return
      setActive("")
      context.notify("语音播放失败，请再试一次。")
    })
  }
  return (
    <div className="elw-actions elw-sounds">
      <audio ref={audio} preload="none" onEnded={() => setActive("")} />
      {sounds.map(({ key, label, ipa }) => (
        <button
          key={key}
          type="button"
          aria-pressed={active === key}
          disabled={!item.media[key]}
          onClick={() => play(key)}
        >
          {active === key ? <Square size={14} /> : <Volume2 size={16} />}
          {label} {ipa}
          {!item.media[key] && <small>{taskStatus(item, key)}</small>}
        </button>
      ))}
    </div>
  )
}

export function WordImage({
  item,
  index,
  quiz = false,
}: {
  item: Item
  index: number
  quiz?: boolean
}) {
  const key = `image-${index}`
  const url = item.media[key]
  const [broken, setBroken] = useState("")
  return (
    <div className="elw-image">
      {url && url !== broken ? (
        <img
          src={url}
          alt={quiz ? "题目配图" : item.content.senses?.[index]?.zh || "义项配图"}
          onError={() => setBroken(url)}
        />
      ) : (
        <div className="elw-placeholder">
          <ImageIcon size={32} />
          <span>{url ? "配图加载失败" : `义项配图 · ${taskStatus(item, key)}`}</span>
          {url && (
            <button type="button" onClick={() => setBroken("")}>
              重新加载
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function WordCard({
  item,
  context,
  manage,
}: {
  item: Item
  context: Context
  manage?: { run: WordAction; busy: boolean }
}) {
  const [selected, setSelected] = useState(0)
  const senses = item.content.senses || []
  const index = Math.min(selected, Math.max(0, senses.length - 1))
  const sense = senses[index]
  const key = `image-${index}`
  const imageTask = item.tasks.find((task) => task.key === key)
  const generating = imageTask && ["queued", "running", "saving"].includes(imageTask.state)
  return (
    <div className="elw-card">
      <div>
        <WordImage item={item} index={index} />
        {manage && sense && (
          <div className="elw-image-tools">
            <button
              type="button"
              disabled={manage.busy || !!generating}
              onClick={() =>
                manage.run(async () => {
                  await invoke(context, imageTask?.state === "failed" ? "retry" : "regenerate", {
                    id: item.id,
                    key,
                  })
                  context.notify("已提交这张配图的生成请求。")
                })
              }
            >
              <RefreshCw size={15} />
              {generating
                ? `配图${taskStatus(item, key)}`
                : imageTask?.state === "failed"
                  ? "重试本义项配图"
                  : "重新生成本义项配图"}
            </button>
          </div>
        )}
      </div>
      <div className="elw-card-copy">
        <h2 lang="en" className="elw-headword">
          {item.source}
        </h2>
        <WordAudio
          key={JSON.stringify([
            item.id,
            index,
            item.media.uk,
            item.media.us,
            item.media[`uk-${index}`],
            item.media[`us-${index}`],
            item.media[`example-${index}`],
          ])}
          item={item}
          context={context}
          sense={index}
        />
        {sense ? (
          <>
            <div className="elw-senses" aria-label="单词义项">
              {senses.map((s, i) => (
                <button
                  key={i}
                  type="button"
                  aria-pressed={i === index}
                  onClick={() => setSelected(i)}
                >
                  <small>{s.pos}</small>
                  {s.zh}
                </button>
              ))}
            </div>
            <p className="elw-example" lang="en">
              {sense.example}
            </p>
            <p className="elw-muted">{sense.translation}</p>
          </>
        ) : (
          <p className="elw-muted">词义和例句 · {taskStatus(item, "text")}</p>
        )}
        {manage && (
          <p className="elw-meta">
            已打印 {item.printed} 次 · 纸上练习 {item.practiced} 次
          </p>
        )}
        {!!item.content.questions?.length && (
          <section className="elw-questions" aria-label="词卡练习题">
            <h3>试着回答</h3>
            {item.content.questions.map((q, i) => (
              <div key={q.prompt + i}>
                <p lang="en">{q.prompt}</p>
                <details>
                  <summary>查看参考答案</summary>
                  <p lang="en">{q.answer}</p>
                </details>
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  )
}

const emptySense = (): Sense => ({ pos: "", zh: "", example: "", translation: "" })
export function WordEditor({
  item,
  context,
  run,
  busy,
  close,
}: {
  item: Item
  context: Context
  run: WordAction
  busy: boolean
  close: () => void
}) {
  // Keep the version paired with the draft, including during background library refreshes.
  const [base] = useState(item)
  const [senses, setSenses] = useState(() =>
    base.content.senses?.length ? base.content.senses.map((s) => ({ ...s })) : [emptySense()],
  )
  const [uk, setUk] = useState(base.content.ipaUK || "")
  const [us, setUs] = useState(base.content.ipaUS || "")
  const fields = [
    ["pos", "词性"],
    ["zh", "中文释义"],
    ["example", "英文例句"],
    ["translation", "例句翻译"],
    ["ipaUK", "本义项英音音标"],
    ["ipaUS", "本义项美音音标"],
  ] as const
  const content: Item["content"] = {}
  if (JSON.stringify(senses) !== JSON.stringify(base.content.senses)) content.senses = senses
  if (uk.trim() !== (base.content.ipaUK || "")) content.ipaUK = uk.trim()
  if (us.trim() !== (base.content.ipaUS || "")) content.ipaUS = us.trim()
  const stale = base.version !== item.version
  return (
    <form
      className="elw-editor"
      onSubmit={(event) => {
        event.preventDefault()
        if (stale) return
        run(async () => {
          await invoke(context, "edit", {
            id: item.id,
            version: base.version,
            content,
          })
          close()
          context.notify("单词内容已保存。")
        })
      }}
    >
      <h2>编辑 {base.source}</h2>
      <fieldset disabled={busy}>
        <div className="elw-form-grid">
          <label>
            英音音标
            <input value={uk} onChange={(e) => setUk(e.target.value)} />
          </label>
          <label>
            美音音标
            <input value={us} onChange={(e) => setUs(e.target.value)} />
          </label>
        </div>
        {senses.map((s, i) => (
          <fieldset key={i}>
            <legend>义项 {i + 1}</legend>
            <div className="elw-form-grid">
              {fields.map(([k, label]) => (
                <label key={k}>
                  {label}
                  <input
                    required={k === "zh"}
                    value={s[k] ?? ""}
                    onChange={(e) => {
                      const value = e.target.value
                      setSenses((old) =>
                        old.map((row, n) => (i === n ? { ...row, [k]: value } : row)),
                      )
                    }}
                  />
                </label>
              ))}
            </div>
            {senses.length > 1 && (
              <button
                type="button"
                onClick={() => setSenses((old) => old.filter((_, n) => n !== i))}
              >
                移除此义项
              </button>
            )}
          </fieldset>
        ))}
        <button type="button" onClick={() => setSenses((old) => [...old, emptySense()])}>
          添加义项
        </button>
      </fieldset>
      {stale && <p role="alert">词条已更新。请取消编辑，重新打开最新内容。</p>}
      <div className="elw-actions">
        <button type="button" disabled={busy} onClick={close}>
          取消编辑
        </button>
        <button
          className="elw-primary"
          disabled={
            busy || stale || !Object.keys(content).length || senses.some((s) => !s.zh.trim())
          }
        >
          保存修改
        </button>
      </div>
    </form>
  )
}
