import { useState } from "react"
import type { Item } from "./shared"
import {
  Back,
  resultLabels,
  Scene,
  SpeechButton,
  type DialogueAudio,
  type DialogueResult,
} from "./dialogue-tools"

type Props = {
  item: Item
  audio: DialogueAudio
  position: number
  total: number
  busy: boolean
  exit: () => void
  skip: () => void
  finish: (result: DialogueResult) => void
}

function sentenceHint(en: string) {
  const words = en.trim().split(/\s+/)
  if (words.length < 2) return "试着回想第一个音，再说出整句。"
  const count = Math.min(3, Math.ceil(words.length / 3))
  return `${words.slice(0, count).join(" ")} ___${/[?!.]$/.exec(en.trim())?.[0] ?? ""}`
}

export function DialoguePractice({
  item,
  audio,
  position,
  total,
  busy,
  exit,
  skip,
  finish,
}: Props) {
  const turns = item.content.turns ?? []
  const roles = [...new Set(turns.map((t) => t.role))]
  const recite = roles.length <= 1
  const [roleIndex, setRoleIndex] = useState(recite ? 0 : 1)
  const [step, setStep] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const [hint, setHint] = useState(false)
  const role = roles[roleIndex]
  const targets = turns.flatMap((turn, i) => (turn.role === role ? [i] : []))
  const target = targets[step]
  const turn = turns[target]
  if (!turn)
    return (
      <section className="el-feature">
        <Back onClick={exit}>退出练习</Back>
        <p>这张卡的文字已更新，请重新开始。</p>
      </section>
    )
  const last = step === targets.length - 1
  const cues = recite ? [] : turns.map((_, i) => i).slice((targets[step - 1] ?? -1) + 1, target)
  const replies = recite ? [] : turns.map((_, i) => i).slice(target + 1, targets[step + 1])
  function reveal() {
    audio.stop()
    setRevealed(true)
    if (
      !recite &&
      roleIndex === 0 &&
      replies.length &&
      replies.every((i) => item.media[`turn-${i}`])
    )
      audio.play(item, replies)
  }
  function resetStep() {
    audio.stop()
    setRevealed(false)
    setHint(false)
  }
  return (
    <section className="el-feature eld-practice" aria-label="口头练习">
      <div className="el-topline">
        <Back onClick={exit}>退出练习</Back>
        <div className="eld-progress" aria-label={`第 ${position} 张，共 ${total} 张`}>
          <span>
            {position} / {total}
          </span>
          <progress value={position} max={total} />
        </div>
      </div>
      <div className="eld-spread">
        <Scene item={item} />
        <div className="eld-practice-copy">
          {(targets.length > 1 || roles.length > 2) && (
            <p className="el-muted">
              角色 {role} · 第 {step + 1} / {targets.length} 句
            </p>
          )}
          {cues.map((i) => (
            <div key={i} className={revealed ? "eld-cue eld-quiet" : "eld-cue"}>
              <SpeechButton item={item} index={i} audio={audio} />
              <span lang="en">{turns[i].en}</span>
            </div>
          ))}
          {recite && !revealed && (
            <>
              <h2>听示范，自己复述</h2>
              <div className="el-actions">
                <SpeechButton item={item} index={target} audio={audio} />
                <span className="el-muted">
                  {item.media[`turn-${target}`] ? "播放示范" : "语音尚未就绪，可查看原句对照。"}
                </span>
              </div>
            </>
          )}
          {!recite && !cues.length && !revealed && (
            <h2>
              {step === 0 ? `请用角色 ${role} 的话开始对话` : `请接着说出角色 ${role} 的下一句`}
            </h2>
          )}
          {!revealed && hint && (
            <p className="eld-hint">
              <span>句型提示</span> {sentenceHint(turn.en)}
            </p>
          )}
          {revealed && (
            <div aria-live="polite">
              <div className="eld-cue">
                <SpeechButton item={item} index={target} audio={audio} />
                <strong lang="en">{turn.en}</strong>
              </div>
              {turn.zh && <p className="eld-translation">{turn.zh}</p>}
              {replies.map((i) => (
                <div key={i} className="eld-reply">
                  <small>角色 {turns[i].role}</small>
                  <div className="el-actions">
                    <span lang="en">{turns[i].en}</span>
                    <SpeechButton item={item} index={i} audio={audio} />
                  </div>
                  {turns[i].zh && <span className="el-muted">{turns[i].zh}</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="eld-practice-footer">
        {!revealed ? (
          <div className="el-actions">
            <button className="el-primary" onClick={reveal}>
              {recite ? "查看原句对照" : roleIndex === 0 ? "查看参考说法" : "查看参考回答"}
            </button>
            <button className="el-link" aria-pressed={hint} onClick={() => setHint(!hint)}>
              {hint ? "收起提示" : "给我提示"}
            </button>
          </div>
        ) : !last ? (
          <button
            className="el-primary"
            onClick={() => {
              resetStep()
              setStep(step + 1)
            }}
          >
            继续下一句
          </button>
        ) : (
          <fieldset disabled={busy} className="eld-assessment">
            <legend>{recite ? "这次复述得怎么样？" : "这次答得怎么样？"}</legend>
            <div>
              {(Object.entries(resultLabels) as [DialogueResult, string][]).map(
                ([value, label]) => (
                  <button className="el-secondary" key={value} onClick={() => finish(value)}>
                    {label}
                  </button>
                ),
              )}
            </div>
          </fieldset>
        )}
        <div className="el-actions eld-minor">
          {!recite && revealed && (
            <button
              className="el-link"
              disabled={busy}
              onClick={() => {
                resetStep()
                setStep(0)
                setRoleIndex((roleIndex + 1) % roles.length)
              }}
            >
              {roles.length === 2
                ? roleIndex === 1
                  ? "换我提问"
                  : "换我回答"
                : `换为角色 ${roles[(roleIndex + 1) % roles.length]}`}
            </button>
          )}
          <button className="el-link" disabled={busy} onClick={skip}>
            跳过这张
          </button>
        </div>
      </div>
    </section>
  )
}
