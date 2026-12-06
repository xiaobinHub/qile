import { useState } from "react"
import type { Item } from "./shared"
import { Back } from "./dialogue-tools"

type Props = {
  item: Item
  busy: boolean
  close: () => void
  save: (body: Record<string, unknown>) => void
}
export function DialogueEditor({ item, busy, close, save }: Props) {
  const [base, setBase] = useState(item)
  const [mode, setMode] = useState<"source" | "turns">(
    item.content.turns?.length ? "turns" : "source",
  )
  const [source, setSource] = useState(item.source)
  const [turns, setTurns] = useState(() => (item.content.turns ?? []).map((t) => ({ ...t })))
  const stale = base.version !== item.version

  function reload() {
    setBase(item)
    if (!item.content.turns?.length) setMode("source")
    setSource(item.source)
    setTurns((item.content.turns ?? []).map((t) => ({ ...t })))
  }
  function editTurn(index: number, field: "role" | "en" | "zh", value: string) {
    setTurns((list) => list.map((turn, i) => (i === index ? { ...turn, [field]: value } : turn)))
  }
  function apply() {
    if (stale || busy) return
    const change =
      mode === "source"
        ? { source: source.trim() }
        : {
            content: {
              turns: turns.map((t) => ({ role: t.role.trim(), en: t.en.trim(), zh: t.zh.trim() })),
            },
          }
    save({ id: base.id, version: base.version, ...change })
  }
  const changed =
    mode === "source"
      ? source.trim() !== base.source && !!source.trim()
      : turns.length > 0 &&
        turns.every((t) => t.en.trim() && t.zh.trim() && t.role.trim()) &&
        JSON.stringify(turns) !== JSON.stringify(base.content.turns)
  return (
    <section className="el-feature eld-edit">
      <Back onClick={close}>对话卡</Back>
      <h1>编辑对话卡</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          apply()
        }}
      >
        <fieldset disabled={busy} className="el-fields">
          <div className="el-tabbar">
            {!!base.content.turns?.length && (
              <button
                type="button"
                aria-pressed={mode === "turns"}
                onClick={() => setMode("turns")}
              >
                逐句编辑
              </button>
            )}
            <button
              type="button"
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
            >
              修改原文
            </button>
          </div>
          {mode === "source" ? (
            <label className="el-stack">
              教材原文
              <textarea
                required
                maxLength={4000}
                rows={7}
                value={source}
                onChange={(e) => setSource(e.target.value)}
              />
              <small>保存后会按新原文重新准备对话。</small>
            </label>
          ) : (
            turns.map((turn, i) => (
              <fieldset className="eld-edit-turn" key={i}>
                <legend>第 {i + 1} 句</legend>
                <label className="el-stack">
                  角色
                  <select value={turn.role} onChange={(e) => editTurn(i, "role", e.target.value)}>
                    {[...new Set(["A", "B", turn.role])].map((role) => (
                      <option key={role}>{role}</option>
                    ))}
                  </select>
                </label>
                {(["en", "zh"] as const).map((key) => (
                  <label key={key} className="el-stack">
                    {key === "en" ? "英文" : "中文"}
                    <input
                      value={turn[key]}
                      required
                      maxLength={1200}
                      onChange={(e) => editTurn(i, key, e.target.value)}
                    />
                  </label>
                ))}
              </fieldset>
            ))
          )}
          {stale && (
            <p role="alert" className="el-error">
              卡片已更新。
              <button type="button" className="el-link" onClick={reload}>
                载入最新版本
              </button>
            </p>
          )}
          <div className="el-actions">
            <button className="el-primary" disabled={!changed || stale}>
              保存修改
            </button>
            <button type="button" className="el-link" onClick={close}>
              取消
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  )
}
