import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { invoke, LearningRequestError, type Context, type Word } from "./shared"

type Voice = { audio: string; type: "1" | "2"; phonetic: string }
export type Phone = { locale: "uk" | "us"; ipa: string; pos: string[]; voice: Voice | null }
export type Example = { en: string; zh: string; source: string; playable: boolean }
export type Sense = { pos: string; zh: string; examples: number[]; detail: string; tags: string[] }
export type Reading = { title: string; phones: number[]; senses: number[]; reviewed: boolean }
export type Definition = {
  state: "matched" | "partial"
  headwordPhones?: Phone[]
  phones: Phone[]
  readings: Reading[]
  senses: Sense[]
  summaries: { pos: string; zh: string }[]
  commonMeanings?: { pos: string; zh: string }[]
  examples: Example[]
  forms: { name: string; value: string }[]
  phrases: { en: string; zh: string }[]
  tags: string[]
}
type Sections = {
  core: Definition | { state: "missing" | "suggestions"; suggestions: string[] }
  more: { sections: { title: string; items: { label: string; text: string; note: string }[] }[] }
}

// The parent keys the entry by child, word and revision. Only keep this open entry in memory.
export function useLookup<K extends keyof Sections>(
  context: Context,
  { id, version }: Word,
  section: K,
  enabled = true,
) {
  const [data, setData] = useState<Sections[K]>()
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled || context.signal.aborted) return
    let current = true
    invoke<Sections[K]>(context, "wordbook-detail", { id, version, section }).then(
      (response) => {
        if (current && !context.signal.aborted) setData(response)
      },
      (cause) => {
        if (!current || context.signal.aborted) return
        setError(
          cause instanceof LearningRequestError
            ? cause.message
            : section === "more"
              ? "更多用法暂时无法加载。"
              : "暂时无法查询，请检查网络后重试。",
        )
      },
    )
    return () => {
      current = false
    }
  }, [context, id, version, section, attempt, enabled])
  return {
    data,
    error,
    retry: () => {
      setError("")
      setAttempt((v) => v + 1)
    },
  }
}

export type Player = ReturnType<typeof usePronunciation>

export function usePronunciation(context: Context) {
  const current = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState("")
  const [failed, setFailed] = useState(false)
  const stop = useCallback(() => {
    const audio = current.current
    current.current = null
    if (audio) {
      audio.onerror = audio.onended = null
      audio.pause()
      audio.removeAttribute("src")
      audio.load()
    }
    setPlaying("")
    setFailed(false)
  }, [])

  useLayoutEffect(() => {
    const unsubscribe = context.onVisibility((active) => {
      if (!active) stop()
    })
    const hide = () => {
      if (document.hidden) stop()
    }
    context.signal.addEventListener("abort", stop)
    document.addEventListener("visibilitychange", hide)
    window.addEventListener("pagehide", stop)
    return () => {
      unsubscribe()
      context.signal.removeEventListener("abort", stop)
      document.removeEventListener("visibilitychange", hide)
      window.removeEventListener("pagehide", stop)
      stop()
    }
  }, [context, stop])

  function play(id: string, voice: Voice | string) {
    stop()
    if (playing === id || !context.isActive() || context.signal.aborted) return
    const params = new URLSearchParams()
    if (typeof voice === "string") {
      params.set("audio", voice)
      params.set("le", "eng")
    } else {
      params.set("audio", voice.audio)
      if (voice.phonetic) params.set("phonetic", voice.phonetic)
      params.set("type", voice.type)
    }
    // Play directly within the tap gesture, including on iOS. Never accept an upstream URL.
    const audio = new Audio()
    current.current = audio
    const fail = () => {
      if (current.current !== audio) return
      stop()
      setFailed(true)
    }
    audio.onerror = fail
    audio.onended = () => {
      if (current.current === audio) stop()
    }
    audio.src = "https://dict.youdao.com/dictvoice?" + params
    setPlaying(id)
    void audio.play().catch(fail)
  }

  return { playing, failed, stop, play }
}
