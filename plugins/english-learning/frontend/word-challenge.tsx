import { useState } from "react"
import { Check, RotateCcw } from "lucide-react"
import { invoke, type Challenge, type Context, type Item } from "./shared"
import { WordCard, WordImage, WordMark, type WordAction } from "./word-card"

export function validRound(round: Challenge) {
  const ids = new Set(round.words.map((w) => w.id))
  const targets = new Set(round.questions.map((q) => q.target))
  return (
    round.words.length === 5 &&
    ids.size === 5 &&
    round.words.every((w) => w.kind === "word") &&
    round.questions.length === 5 &&
    targets.size === 5 &&
    round.questions.every(
      (q) =>
        ids.has(q.target) &&
        q.choices.includes(q.target) &&
        q.choices.length >= 2 &&
        new Set(q.choices).size === q.choices.length &&
        q.choices.every((id) => ids.has(id)),
    ) &&
    Number.isInteger(round.index) &&
    round.index >= 0 &&
    (round.phase === "result"
      ? round.answers.length === 5
      : round.index < 5 && round.answers.length === (round.phase === "quiz" ? round.index : 0))
  )
}
export function roundPosition(round: Challenge) {
  return round.phase === "result" ? 10 : round.index + (round.phase === "quiz" ? 5 : 0)
}
export function WordChallenge({
  round,
  context,
  run,
  busy,
  update,
  list,
  again,
  liveWords,
}: {
  round: Challenge
  context: Context
  run: WordAction
  busy: boolean
  update: (r: Challenge) => void
  list: () => void
  again: () => void
  liveWords: Item[]
}) {
  const [review, setReview] = useState<number | null>(null)
  const [feedback, setFeedback] = useState<number | null>(null)
  const wordById = new Map(round.words.map((w) => [w.id, w]))
  function step(answer?: string) {
    run(async () => {
      const { challenge } = await invoke<{ challenge: Challenge }>(context, "challenge-step", {
        id: round.id,
        index: round.index,
        phase: round.phase,
        ...(answer ? { answer } : {}),
      })
      if (!validRound(challenge)) throw Error("挑战数据不完整，请重新进入本轮。")
      setReview(null)
      if (answer) setFeedback(round.index)
      update(challenge)
    })
  }
  if (round.phase === "learn") {
    const index = Math.min(review ?? round.index, round.index)
    const item = round.words[index]
    return (
      <>
        <div className="elw-heading">
          <h1>单词挑战</h1>
          <span>学习 {index + 1} / 5</span>
        </div>
        <progress aria-label="学习进度" value={index + 1} max={5} />
        <WordCard key={item.id} item={item} context={context} />
        <div className="elw-round-footer">
          <div className="elw-tokens" aria-label="本轮词单">
            {round.words.map((w, i) => (
              <span key={w.id} data-current={i === index} lang="en">
                {w.source}
              </span>
            ))}
          </div>
          <div className="elw-actions">
            {index > 0 && (
              <button disabled={busy} onClick={() => setReview(index - 1)}>
                上一个词
              </button>
            )}
            <button
              className="elw-primary"
              disabled={busy}
              onClick={() => (index < round.index ? setReview(index + 1) : step())}
            >
              {index === 4 ? "学完了，开始练习" : "下一个词"}
            </button>
          </div>
        </div>
      </>
    )
  }
  if (round.phase === "quiz" || feedback !== null) {
    const index = feedback ?? round.index
    const q = round.questions[index]
    const item = wordById.get(q.target)!
    const chosen = round.answers[index]
    return (
      <>
        <div className="elw-heading">
          <h1>单词挑战</h1>
          <span>练习 {index + 1} / 5</span>
        </div>
        <progress aria-label="答题进度" value={round.answers.length} max={5} />
        <div className="elw-quiz">
          <p className="elw-muted">选出对应的单词</p>
          {item.media["image-0"] && <WordImage item={item} index={0} quiz />}
          <h2>{q.prompt || item.content.senses?.[0]?.zh}</h2>
          {q.prompt && <p className="elw-muted">{item.content.senses?.[0]?.zh}</p>}
          <div className="elw-choices">
            {q.choices.map((id, i) => (
              <button
                key={id}
                lang="en"
                disabled={busy || !!chosen}
                data-result={
                  chosen
                    ? id === q.target
                      ? "right"
                      : id === chosen
                        ? "wrong"
                        : undefined
                    : undefined
                }
                onClick={() => step(id)}
              >
                <small>{String.fromCharCode(65 + i)}</small>
                {wordById.get(id)!.source}
              </button>
            ))}
          </div>
          {chosen && (
            <div className="elw-feedback" aria-live="polite">
              <strong>{chosen === q.target ? "答对了" : `正确答案是 ${item.source}`}</strong>
              <button disabled={busy} className="elw-primary" onClick={() => setFeedback(null)}>
                {index === 4 ? "查看结果" : "下一题"}
              </button>
            </div>
          )}
        </div>
      </>
    )
  }
  const score = round.questions.filter((q, i) => q.target === round.answers[i]).length
  return (
    <>
      <div className="elw-heading">
        <h1>挑战完成</h1>
        <span>已学习 5 个词</span>
      </div>
      <div className="elw-score">
        <strong>
          {score}
          <small> / 5</small>
        </strong>
        <span>答对题数</span>
      </div>
      {round.questions.map((q, i) => {
        const item = wordById.get(q.target)!
        const current = liveWords.find((w) => w.id === item.id)
        const correct = round.answers[i] === q.target
        return (
          <div key={item.id} className="elw-result-row">
            <strong lang="en">{item.source}</strong>
            <span>
              {correct ? <Check size={16} /> : <RotateCcw size={15} />}{" "}
              {correct ? "答对" : "需要再练"}
            </span>
            {current && <WordMark item={current} context={context} run={run} busy={busy} />}
          </div>
        )
      })}
      <div className="elw-bottom elw-actions">
        <button className="elw-primary" disabled={busy} onClick={list}>
          返回单词书
        </button>
        <button disabled={busy} onClick={again}>
          再挑战一组
        </button>
      </div>
    </>
  )
}
