import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowRight } from "lucide-react"
import { Button } from "@shared/components/ui/button"
import sentenceArtwork from "./artwork/sentences.webp?inline"
import wordArtwork from "./artwork/wordbook.webp?inline"
import { useWordPrintRecords, Words, type WordSkill } from "./words"
import { useEntryField } from "./entry-field"
import { ImportDialog } from "./import-dialog"
import { PageHeading } from "./page-heading"
import { SentenceBook, useSentencePractice } from "./sentences"
import {
  message,
  readSentences,
  readWordBook,
  type Context,
  type Sentence,
  type Word,
} from "./shared"

type Page = "home" | "words" | "sentences"
type EntryUpdate<T> = (entry: T) => T

function useEntries<T extends { id: string }>(
  context: Context,
  read: (context: Context) => Promise<T[]>,
  active: boolean,
) {
  const [entries, setEntries] = useState<T[]>()
  const [error, setError] = useState("")
  const request = useRef<Map<string, EntryUpdate<T>> | undefined>(undefined)
  const refresh = useCallback(async () => {
    const patches = new Map<string, EntryUpdate<T>>()
    request.current = patches
    try {
      const result = await read(context)
      if (request.current === patches && !context.signal.aborted) {
        setEntries(result.map((entry) => patches.get(entry.id)?.(entry) ?? entry))
        setError("")
      }
    } catch (problem) {
      if (request.current === patches && !context.signal.aborted) setError(message(problem))
    } finally {
      if (request.current === patches) request.current = undefined
    }
  }, [context, read])

  const patchEntry = useCallback((id: string, update: EntryUpdate<T>) => {
    // Keep saves that finish while an earlier list read is still in progress.
    const patches = request.current
    const previous = patches?.get(id)
    patches?.set(id, previous ? (entry) => update(previous(entry)) : update)
    setEntries((current) => current?.map((entry) => (entry.id === id ? update(entry) : entry)))
  }, [])

  useEffect(() => {
    if (!active) return
    const visible = () => {
      if (!document.hidden && context.isActive()) void refresh()
    }
    visible()
    const unsubscribe = context.onVisibility((isActive) => {
      if (isActive) visible()
    })
    document.addEventListener("visibilitychange", visible)
    return () => {
      request.current = undefined
      unsubscribe()
      document.removeEventListener("visibilitychange", visible)
    }
  }, [active, context, refresh])
  return { entries, error, refresh, patchEntry }
}

const sections = [
  { id: "words", label: "单词书", description: "查释义、听发音和生成字帖", artwork: wordArtwork },
  {
    id: "sentences",
    label: "句子练习",
    description: "收录句子和短对话",
    artwork: sentenceArtwork,
  },
] as const

export function App({ context }: { context: Context }) {
  const [page, setPage] = useState<Page>("home")
  const [importing, setImporting] = useState(false)
  const wordBook = useEntries(context, readWordBook, page === "words")
  const wordSkills = useEntryField<Word, WordSkill>(
    context,
    "wordbook-mastery",
    wordBook.patchEntry,
  )
  const wordPrintRecords = useWordPrintRecords(context, wordBook.refresh)
  const sentenceBook = useEntries(context, readSentences, page === "sentences")
  const sentenceMarks = useEntryField<Sentence, "mark">(
    context,
    "sentence-mark",
    sentenceBook.patchEntry,
  )
  const sentencePractice = useSentencePractice(context, sentenceBook.patchEntry)
  const current = page === "words" ? wordBook : sentenceBook
  const viewport = useRef<HTMLDivElement>(null)
  function navigate(next: Page) {
    setPage(next)
    viewport.current?.scrollTo(0, 0)
  }
  const home = () => navigate("home")
  return (
    <div className="eng-app english-learning-ui" ref={viewport}>
      {page === "home" ? (
        <section className="english-learning elw eng-home">
          <PageHeading title="英语学习" />
          <div className="elw-body eng-home-cards">
            {sections.map(({ id, label, description, artwork }) => (
              <button
                type="button"
                key={id}
                className={`eng-home-card eng-home-card--${id}`}
                onClick={() => navigate(id)}
              >
                <img className="eng-home-artwork" src={artwork} alt="" draggable={false} />
                <span className="eng-home-copy">
                  <strong>{label}</strong>
                  <small>{description}</small>
                  <span className="eng-home-arrow" aria-hidden="true">
                    <ArrowRight size={18} />
                  </span>
                </span>
              </button>
            ))}
          </div>
        </section>
      ) : (
        <>
          {!current.entries && (
            <section className="english-learning elw">
              <PageHeading
                title={page === "words" ? "单词书" : "句子练习"}
                back={{ label: "返回英语学习", onClick: home }}
              />
              <div className="elw-body">
                {current.error ? (
                  <div className="eng-alert" role="alert">
                    <span>{current.error}</span>
                    <Button variant="outline" size="sm" onClick={() => void current.refresh()}>
                      重新加载
                    </Button>
                  </div>
                ) : (
                  <p className="eng-empty" role="status">
                    正在加载…
                  </p>
                )}
              </div>
            </section>
          )}
          {current.entries && current.error && (
            <div className="eng-alert" role="alert">
              <span>{current.error}</span>
              <Button variant="outline" size="sm" onClick={() => void current.refresh()}>
                重新加载
              </Button>
            </div>
          )}
          {page === "words" && wordBook.entries && (
            <>
              {wordPrintRecords.error && (
                <div className="eng-alert" role="alert">
                  <span>{wordPrintRecords.error}</span>
                  <Button variant="outline" size="sm" onClick={() => void wordPrintRecords.retry()}>
                    重试计数
                  </Button>
                </div>
              )}
              <Words
                context={context}
                words={wordBook.entries}
                skills={wordSkills}
                recordPrint={wordPrintRecords.record}
                refresh={wordBook.refresh}
                viewport={viewport}
                home={home}
                openImport={() => setImporting(true)}
              />
              {importing && (
                <ImportDialog
                  context={context}
                  words={wordBook.entries}
                  close={() => setImporting(false)}
                  refreshWords={wordBook.refresh}
                  saved={(created, existing) => {
                    setImporting(false)
                    context.notify(
                      created
                        ? `已录入 ${created} 个单词${existing ? `，跳过 ${existing} 个重复项` : ""}。`
                        : "这些单词已收录。",
                    )
                    void wordBook.refresh()
                  }}
                />
              )}
            </>
          )}
          {page === "sentences" && sentenceBook.entries && (
            <SentenceBook
              context={context}
              sentences={sentenceBook.entries}
              marks={sentenceMarks}
              practice={sentencePractice}
              refresh={sentenceBook.refresh}
              home={home}
            />
          )}
        </>
      )}
    </div>
  )
}
