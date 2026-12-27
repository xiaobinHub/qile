import type { PluginContext } from "@plugin-sdk/index"

export type Context = PluginContext
export const wordMarks = ["待学习", "学习中", "重点练习", "已学会"] as const
export type WordMark = (typeof wordMarks)[number]
export function wordMarkLabel(mark: WordMark | "待练习") {
  // Keep the saved value for existing mastered words.
  return mark === "已学会" ? "学会了" : mark
}
export const wordStatuses = ["生词", "学习中", "会读", "会写"] as const
export type WordStatus = (typeof wordStatuses)[number]
export type Word = {
  id: string
  source: string
  gloss: string
  glossPollAfter?: number
  mark: WordStatus
  version: number
  printed: number
  importOrder?: { at: string; batchId: string; index: number }
}
export function wordKey(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase()
}
export const sentenceMarks = ["待练习", "重点练习", "已学会"] as const
export type SentenceMark = (typeof sentenceMarks)[number]
export type Sentence = {
  id: string
  source: string
  mark: SentenceMark
  version: number
  createdAt: string | null
  practiced: number
  lastPracticedAt: string | null
  turns: { role: string; en: string; zh: string }[]
}
export type Kind = "word" | "dialogue"
export type TaskState = "queued" | "running" | "saving" | "ready" | "failed" | "unconfigured"
export type Item = {
  id: string
  kind: Kind
  source: string
  mark: WordMark | SentenceMark
  paused: boolean
  version: number
  createdAt?: string
  lastResult?: "independent" | "hinted" | "again"
  lastPracticedAt?: string
  batchId?: string
  content: {
    ipaUK?: string
    ipaUS?: string
    senses?: {
      pos: string
      zh: string
      example: string
      translation: string
      ipaUK?: string
      ipaUS?: string
    }[]
    turns?: { role: string; en: string; zh: string }[]
    questions?: { prompt: string; answer: string }[]
    scene?: string
  }
  media: Record<string, string>
  tasks: { key: string; state: TaskState; detail?: string }[]
  printed: number
  practiced: number
}
export type Receipt = {
  id: string
  createdAt: string
  words: { id: string; word: string }[]
  done: string[]
}
export type Challenge = {
  id: string
  phase: "learn" | "quiz" | "result"
  index: number
  words: Item[]
  questions: { target: string; choices: string[]; prompt?: string }[]
  answers: string[]
}
export type Library = {
  items: Item[]
  challenge: Challenge | null
  receipts: Receipt[]
  canConfigure: boolean
}
export type PageProps = {
  context: Context
  library: Library
  refresh: () => Promise<void>
  home: () => void
  openImport: (kind: Kind) => void
  openProgress: () => void
  initialItemId?: string
}

type Reply<T> = { ok: true; data: T } | { ok: false; error: { code?: string; message: string } }

export class LearningRequestError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}
export function operationId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID()
  // getRandomValues is also available on local HTTP origins.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-")
}

export async function invoke<T>(
  context: Context,
  route: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const options = body
    ? {
        method: "POST" as const,
        body:
          route === "library" ||
          route === "wordbook" ||
          route === "sentences" ||
          route === "wordbook-detail"
            ? body
            : { operationId: operationId(), ...body },
      }
    : undefined
  const reply = await context.api<Reply<T>>(route, options)
  if (!reply.ok) throw new LearningRequestError(reply.error.message, reply.error.code)
  return reply.data
}

async function readEntries<T>(context: Context, route: "wordbook" | "sentences", field: string) {
  const entries: T[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const page: Record<string, unknown> & { nextCursor: string | null } = await invoke(
      context,
      route,
      cursor ? { cursor } : undefined,
    )
    entries.push(...(page[field] as T[]))
    cursor = page.nextCursor
    if (cursor) {
      if (seen.has(cursor)) throw new Error("列表分页未更新，请重新加载。")
      seen.add(cursor)
    }
  } while (cursor)
  return entries
}

export async function readWordBook(context: Context) {
  const words = await readEntries<Word>(context, "wordbook", "words")
  return words.sort((a, b) => {
    if (!a.importOrder || !b.importOrder) {
      return Number(Boolean(b.importOrder)) - Number(Boolean(a.importOrder))
    }
    return (
      b.importOrder.at.localeCompare(a.importOrder.at) ||
      a.importOrder.batchId.localeCompare(b.importOrder.batchId) ||
      a.importOrder.index - b.importOrder.index
    )
  })
}

export async function readSentences(context: Context) {
  const sentences = await readEntries<Sentence>(context, "sentences", "sentences")
  return sentences.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
}
export async function readLibrary(context: Context): Promise<Library> {
  type Page = Library & { nextCursor?: string | null }
  const first = await invoke<Page>(context, "library")
  let cursor = first.nextCursor
  const seen = new Set<string>()
  const items = new Map(first.items.map((item) => [item.id, item]))
  const receipts = new Map(first.receipts.map((receipt) => [receipt.id, receipt]))
  while (cursor) {
    if (seen.has(cursor)) throw new Error("学习记录分页未更新，请重新加载。")
    seen.add(cursor)
    const page = await invoke<Page>(context, "library", { cursor })
    page.items.forEach((item) => items.set(item.id, item))
    page.receipts.forEach((receipt) => receipts.set(receipt.id, receipt))
    cursor = page.nextCursor
  }
  return { ...first, items: Array.from(items.values()), receipts: Array.from(receipts.values()) }
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : "操作未完成，请重试。"
}
