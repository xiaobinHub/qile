import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronLeft, Image as ImageIcon, Volume2, Square } from "lucide-react"
import type { Context, Item } from "./shared"

export type Turn = NonNullable<Item["content"]["turns"]>[number]
export type DialogueResult = NonNullable<Item["lastResult"]>

export const resultLabels: Record<DialogueResult, string> = {
  independent: "独立答出",
  hinted: "提示后答出",
  again: "还要再练",
}
export const taskStates: Record<string, string> = {
  queued: "排队中",
  running: "生成中",
  saving: "保存中",
  ready: "已完成",
  failed: "失败",
  unconfigured: "待配置",
}

export function taskName(key: string) {
  if (key === "text") return "对话文字"
  if (key === "image") return "场景图"
  if (key === "questions") return "练习题"
  const match = /^turn-(\d+)$/.exec(key)
  return match ? `第 ${Number(match[1]) + 1} 句语音` : key
}

export function titleOf(item: Item) {
  return (
    item.content.turns?.[0]?.en ||
    item.source.split(/\r?\n/).find((line) => line.trim()) ||
    item.source
  )
}

export function Back({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" className="el-link el-back" onClick={onClick}>
      <ChevronLeft size={16} />
      {children}
    </button>
  )
}

export function Scene({ item, thumbnail = false }: { item: Item; thumbnail?: boolean }) {
  const url = item.media.image
  const [failed, setFailed] = useState("")
  const state = item.tasks.find((task) => task.key === "image")?.state
  // The scene description may contain the answer. It is never used as a practice-image label.
  return (
    <div className={thumbnail ? "eld-thumbnail" : "eld-scene"}>
      {url && url !== failed ? (
        <img
          src={url}
          alt={thumbnail ? "" : "对话场景图"}
          loading={thumbnail ? "lazy" : undefined}
          onError={() => setFailed(url)}
        />
      ) : (
        <div className="eld-placeholder">
          <ImageIcon aria-hidden="true" size={thumbnail ? 24 : 34} />
          {!thumbnail && (
            <span>
              {url
                ? "场景图加载失败"
                : state
                  ? `场景图 · ${taskStates[state] ?? state}`
                  : "等待场景图"}
            </span>
          )}
          {!thumbnail && url && (
            <button type="button" className="el-link" onClick={() => setFailed("")}>
              重新加载
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function useDialogueAudio(context: Context) {
  const player = useRef<HTMLAudioElement | null>(null)
  const sequence = useRef(0)
  const [playing, setPlaying] = useState<number | null>(null)
  const stop = useCallback(() => {
    sequence.current++
    const audio = player.current
    if (audio) {
      audio.onended = null
      audio.onerror = null
      audio.pause()
      audio.removeAttribute("src")
      audio.load()
    }
    setPlaying(null)
  }, [])
  useEffect(() => {
    const hidden = () => {
      if (document.hidden) stop()
    }
    const unsubscribe = context.onVisibility((active) => {
      if (!active) stop()
    })
    document.addEventListener("visibilitychange", hidden)
    context.signal.addEventListener("abort", stop)
    return () => {
      unsubscribe()
      document.removeEventListener("visibilitychange", hidden)
      context.signal.removeEventListener("abort", stop)
      stop()
    }
  }, [context, stop])

  function play(item: Item, indices: number[]) {
    stop()
    if (!indices.length || context.signal.aborted || !context.isActive()) return
    const audio = player.current ?? new Audio()
    player.current = audio
    const ticket = sequence.current
    const fail = () => {
      if (ticket !== sequence.current) return
      stop()
      context.notify("语音播放失败，请重新播放。")
    }
    function start(position: number) {
      if (ticket !== sequence.current) return
      const index = indices[position]
      const url = item.media[`turn-${index}`]
      if (!url) {
        stop()
        return
      }
      audio.onerror = fail
      audio.onended = () => {
        if (position + 1 < indices.length) start(position + 1)
        else stop()
      }
      setPlaying(index)
      audio.src = url
      void audio.play().catch(fail)
    }
    start(0)
  }
  return { playing, play, stop }
}

export type DialogueAudio = ReturnType<typeof useDialogueAudio>

export function SpeechButton({
  item,
  index,
  audio,
}: {
  item: Item
  index: number
  audio: DialogueAudio
}) {
  const active = audio.playing === index
  const task = item.tasks.find((t) => t.key === `turn-${index}`)
  const available = !!item.media[`turn-${index}`]
  const label = available
    ? `${active ? "停止" : "播放"}第 ${index + 1} 句`
    : `第 ${index + 1} 句语音 · ${taskStates[task?.state ?? "queued"]}`
  return (
    <button
      className="el-icon"
      type="button"
      aria-label={label}
      title={label}
      disabled={!available}
      onClick={() => (active ? audio.stop() : audio.play(item, [index]))}
    >
      {active ? <Square size={16} /> : <Volume2 size={20} />}
    </button>
  )
}
