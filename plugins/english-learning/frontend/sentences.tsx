import { Fragment, useMemo, useRef, useState } from "react"
import { ChevronDown, Plus, Search } from "lucide-react"
import { EntryDialog } from "./entry-dialog"
import { EntryMenu, type EntryChange } from "./entry-menu"
import { PageHeading } from "./page-heading"
import { PrintButton } from "./print-button"
import { splitSentenceLine } from "./sentence-lines"
import { sentencePrintDocument } from "./sentence-print"
import {
  invoke,
  message,
  sentenceMarks,
  type Context,
  type Sentence,
  type SentenceMark,
} from "./shared"

const markOptions = sentenceMarks.map((mark) => (
  <option key={mark} value={mark}>
    {mark === "重点练习" ? "需练习" : mark}
  </option>
))

function translationOf(sentence: Sentence) {
  return sentence.turns
    .map(({ zh }) => zh)
    .filter(Boolean)
    .join("\n")
}

function normalizeForSearch(text: string) {
  return text.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ")
}

function SentenceReading({ sentence }: { sentence: Sentence }) {
  const paragraphs = sentence.source.split("\n").map(splitSentenceLine)
  const translation = translationOf(sentence)
  return (
    <div className="eng-sentence-reading">
      <p
        className="eng-sentence-text"
        lang="en"
        data-speakers={paragraphs.some(({ speaker }) => speaker) ? "" : undefined}
      >
        {paragraphs.map(({ speaker, separator, text }, index) => (
          <Fragment key={index}>
            {index > 0 && "\n"}
            <span className="eng-sentence-paragraph">
              {speaker && (
                <span className="eng-sentence-speaker">
                  <strong>{speaker}</strong>
                  {separator}
                </span>
              )}
              {text}
            </span>
          </Fragment>
        ))}
      </p>
      {translation && (
        <p className="eng-sentence-translation" lang="zh-CN">
          {translation}
        </p>
      )}
    </div>
  )
}

function Mark({
  sentence,
  saving,
  change,
}: {
  sentence: Sentence
  saving: boolean
  change: (mark: SentenceMark) => void
}) {
  return (
    <select
      className="elw-mark"
      aria-label="学习标记"
      value={sentence.mark}
      data-mark={sentence.mark}
      disabled={saving}
      onChange={(event) => change(event.target.value as SentenceMark)}
    >
      {markOptions}
    </select>
  )
}

export function SentenceBook({
  context,
  sentences,
  refresh,
  home,
}: {
  context: Context
  sentences: Sentence[]
  refresh: () => Promise<void>
  home: () => void
}) {
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<SentenceMark | "">("")
  const [selected, setSelected] = useState(() => new Set<string>())
  const [operation, setOperation] = useState<EntryChange | "import">()
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const query = normalizeForSearch(search)
  const visible = sentences.filter((item) => {
    if (filter && item.mark !== filter) return false
    return (
      !query ||
      normalizeForSearch(item.source).includes(query) ||
      normalizeForSearch(translationOf(item)).includes(query)
    )
  })
  const chosen = useMemo(
    () => sentences.filter((item) => selected.has(item.id)),
    [sentences, selected],
  )
  const printDocument = useMemo(
    () =>
      chosen.length
        ? sentencePrintDocument(
            chosen.map((item) => ({ source: item.source, translation: translationOf(item) })),
          )
        : undefined,
    [chosen],
  )
  const printKey = chosen.map(({ id, version }) => `${id}:${version}`).join(",")

  function selectForPrint(id: string, checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  async function changeMark(id: string, mark: SentenceMark) {
    if (pending.current) return
    pending.current = true
    setSaving(true)
    try {
      await invoke(context, "sentence-mark", { id, mark })
      await refresh()
    } catch (error) {
      if (!context.signal.aborted) context.notify(message(error))
    } finally {
      pending.current = false
      if (!context.signal.aborted) setSaving(false)
    }
  }
  return (
    <section className="english-learning elw">
      <PageHeading
        title="句子练习"
        count={
          visible.length === sentences.length
            ? `共 ${sentences.length} 张卡`
            : `${visible.length} / ${sentences.length} 张卡`
        }
        back={{ label: "返回英语学习", onClick: home }}
        actions={
          <button type="button" className="elw-primary" onClick={() => setOperation("import")}>
            <Plus size={17} aria-hidden="true" /> 录入句子
          </button>
        }
      />
      <div className="elw-body">
        {sentences.length > 0 && (
          <div className="elw-toolbar eng-sentence-toolbar" data-selected={chosen.length > 0}>
            <div className="elw-filters">
              <label className="elw-search">
                <Search size={17} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="搜索句子内容"
                  placeholder="搜索句子内容"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <label className="eng-sentence-filter">
                <select
                  aria-label="按句子标记筛选"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value as SentenceMark | "")}
                >
                  <option value="">全部标记</option>
                  {markOptions}
                </select>
                <ChevronDown size={15} aria-hidden="true" />
              </label>
            </div>
            <div className="elw-actions">
              {chosen.length > 0 && (
                <>
                  <span className="elw-muted">已选 {chosen.length} 张</span>
                  <button type="button" className="elw-link" onClick={() => setSelected(new Set())}>
                    清空
                  </button>
                </>
              )}
              <PrintButton
                key={printKey}
                context={context}
                documentText={printDocument}
                label="打印句子"
                frameTitle="句子打印文档"
              />
            </div>
          </div>
        )}
        <ul className="eng-sentence-grid">
          {visible.map((item) => (
            <li key={item.id} className="eng-sentence-tile" data-selected={selected.has(item.id)}>
              <label className="eng-sentence-select" title="选入打印">
                <input
                  type="checkbox"
                  aria-label={`选中打印 ${item.source.trim().replace(/\s+/g, " ").slice(0, 80)}`}
                  checked={selected.has(item.id)}
                  onChange={(event) => selectForPrint(item.id, event.target.checked)}
                />
              </label>
              <SentenceReading sentence={item} />
              <div className="eng-sentence-tile-footer">
                <Mark
                  sentence={item}
                  saving={saving}
                  change={(mark) => void changeMark(item.id, mark)}
                />
                <EntryMenu
                  context={context}
                  entry={item}
                  label={`操作 ${item.source
                    .trimStart()
                    .split(/\r\n?|\n/, 1)[0]
                    .slice(0, 80)
                    .trimEnd()}`}
                  onChoose={setOperation}
                />
              </div>
            </li>
          ))}
        </ul>
        {!visible.length && (
          <p className="elw-empty">
            {sentences.length
              ? "没有找到符合当前条件的句子卡。"
              : "还没有句子卡。录入一句想练习的英文吧。"}
          </p>
        )}
      </div>
      {operation && (
        <EntryDialog
          context={context}
          kind="sentence"
          change={operation === "import" ? undefined : operation}
          close={() => setOperation(undefined)}
          saved={async (created) => {
            if (created) {
              setSearch("")
              setFilter("")
            }
            if (operation !== "import" && operation.action === "delete") {
              selectForPrint(operation.entry.id, false)
            }
            await refresh()
          }}
        />
      )}
    </section>
  )
}
