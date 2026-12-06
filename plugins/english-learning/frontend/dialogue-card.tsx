import { useState } from "react"
import { MoreHorizontal } from "lucide-react"
import type { Item } from "./shared"
import {
  Back,
  Scene,
  SpeechButton,
  taskName,
  taskStates,
  type DialogueAudio,
  resultLabels,
} from "./dialogue-tools"

type Props = {
  item: Item
  busy: boolean
  audio: DialogueAudio
  back: () => void
  practice: () => void
  edit: () => void
  variant: () => void
  mutate: (route: string, body: Record<string, unknown>) => void
}
export function DialogueCard({ item, busy, audio, back, practice, edit, variant, mutate }: Props) {
  const [manage, setManage] = useState(false)
  const turns = item.content.turns ?? []
  const allAudio = turns.length > 0 && turns.every((_, i) => item.media[`turn-${i}`])
  return (
    <section className="el-feature" aria-label="对话学习卡">
      <div className="el-topline">
        <Back onClick={back}>对话练习</Back>
        <button
          className="el-icon"
          aria-label="管理卡片"
          aria-expanded={manage}
          onClick={() => setManage(!manage)}
        >
          <MoreHorizontal />
        </button>
      </div>
      {manage && (
        <div className="eld-manage">
          <fieldset className="el-fields" disabled={busy}>
            <div className="el-actions">
              <label>
                学习标记{" "}
                <select
                  value={item.mark === "待学习" ? "待练习" : item.mark}
                  onChange={(e) => mutate("mark", { id: item.id, mark: e.target.value })}
                >
                  {["待练习", "重点练习", "已学会"].map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              </label>
              <button
                className="el-link"
                onClick={() => mutate("mark", { id: item.id, paused: !item.paused })}
              >
                {item.paused ? "恢复练习" : "暂缓练习"}
              </button>
              <button className="el-link" onClick={edit}>
                编辑卡片
              </button>
              <button className="el-link" onClick={variant} disabled={!turns.length}>
                换个场景练
              </button>
            </div>
            <p className="el-muted">
              已练 {item.practiced} 次{item.lastResult && ` · 上次${resultLabels[item.lastResult]}`}
            </p>
            <ul className="eld-tasks">
              {item.tasks.map((task) => (
                <li key={task.key}>
                  <span>{taskName(task.key)}</span>
                  <span className="el-muted">{taskStates[task.state] ?? task.state}</span>
                  {(task.state === "failed" || task.state === "unconfigured") && (
                    <button
                      className="el-link"
                      onClick={() => mutate("retry", { id: item.id, key: task.key })}
                    >
                      重试{taskName(task.key)}
                    </button>
                  )}
                  {task.state === "ready" && (
                    <button
                      className="el-link"
                      onClick={() => mutate("regenerate", { id: item.id, key: task.key })}
                    >
                      重新生成{taskName(task.key)}
                    </button>
                  )}
                  {task.detail && (task.state === "failed" || task.state === "unconfigured") && (
                    <small>{task.detail}</small>
                  )}
                </li>
              ))}
            </ul>
          </fieldset>
        </div>
      )}
      <div className="eld-spread">
        <Scene item={item} />
        <div>
          {turns.length ? (
            <ol className="eld-turns">
              {turns.map((turn, i) => (
                <li key={i}>
                  <span className="eld-role">{turn.role}</span>
                  <div>
                    <div className="eld-turn-line">
                      <strong lang="en">{turn.en}</strong>
                      <SpeechButton item={item} index={i} audio={audio} />
                    </div>
                    {turn.zh && <p>{turn.zh}</p>}
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <>
              <h2>教材原文</h2>
              <p className="eld-source" lang="en">
                {item.source}
              </p>
              <p className="el-muted">
                对话文字 ·{" "}
                {taskStates[item.tasks.find((task) => task.key === "text")?.state ?? "queued"]}
              </p>
            </>
          )}
          <div className="el-actions eld-card-actions">
            {item.paused ? (
              <button
                className="el-primary"
                disabled={busy}
                onClick={() => mutate("mark", { id: item.id, paused: false })}
              >
                恢复这张卡
              </button>
            ) : (
              <button className="el-primary" disabled={!turns.length || busy} onClick={practice}>
                开始练习
              </button>
            )}
            <button
              className="el-link"
              disabled={!allAudio}
              onClick={() => {
                if (audio.playing !== null) audio.stop()
                else
                  audio.play(
                    item,
                    turns.map((_, i) => i),
                  )
              }}
            >
              {audio.playing !== null ? "停止播放" : "听整段"}
            </button>
          </div>
          {item.tasks.some((t) => t.state === "failed" || t.state === "unconfigured") &&
            !manage && (
              <button className="el-link eld-help" onClick={() => setManage(true)}>
                查看待处理的生成项
              </button>
            )}
        </div>
      </div>
    </section>
  )
}
