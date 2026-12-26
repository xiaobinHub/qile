import { Fragment, memo, useCallback, useId, useMemo, useRef, useState } from "react"
import { Check, Plus, Search } from "lucide-react"
import { EntryDialog } from "./entry-dialog"
import type { useEntryField } from "./entry-field"
import { EntryMenu, type EntryChange } from "./entry-menu"
import { ListEmptyState } from "./list-empty-state"
import { PageHeading } from "./page-heading"
import { PrintButton } from "./print-button"
import { splitSentenceLine } from "./sentence-lines"
import { sentencePrintDocument } from "./sentence-print"
import {
  invoke,
  message,
  operationId,
  sentenceMarks,
  type Context,
  type Sentence,
  type SentenceMark,
} from "./shared"

const markChoices = sentenceMarks.map((value) => ({
  value,
  label: value === "重点练习" ? "需加强" : value,
}))
const filterChoices = [{ value: "", label: "全部标记" }, ...markChoices] as const
const practiceTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
})

type PracticeRequest = { operationId: string; saving: boolean }
type SentenceMarks = ReturnType<typeof useEntryField<Sentence, "mark">>
type SentencePractice = ReturnType<typeof useSentencePractice>

export function useSentencePractice(
  context: Context,
  patchSentence: (id: string, update: (entry: Sentence) => Sentence) => void,
) {
  const requests = useRef(new Map<string, PracticeRequest>())
  const [pending, setPending] = useState<ReadonlyMap<string, PracticeRequest>>(() => new Map())

  const record = useCallback(
    async (id: string) => {
      const active = requests.current
      const previous = active.get(id)
      if (previous?.saving) return
      // A lost response may already have recorded this practice. Retry the same operation.
      const attempt = previous?.operationId ?? operationId()
      active.set(id, { operationId: attempt, saving: true })
      setPending(new Map(active))
      try {
        const summary = await invoke<Pick<Sentence, "practiced" | "lastPracticedAt">>(
          context,
          "sentence-practice",
          { id, operationId: attempt },
        )
        active.delete(id)
        if (!context.signal.aborted) {
          patchSentence(id, (entry) =>
            summary.practiced < (entry.practiced ?? 0)
              ? entry
              : {
                  ...entry,
                  practiced: summary.practiced,
                  lastPracticedAt: summary.lastPracticedAt,
                },
          )
        }
      } catch (error) {
        active.set(id, { operationId: attempt, saving: false })
        if (!context.signal.aborted) context.notify(message(error))
      } finally {
        if (!context.signal.aborted) setPending(new Map(active))
      }
    },
    [context, patchSentence],
  )
  return { pending, record }
}

function translationOf(sentence: Sentence) {
  return sentence.turns
    .map(({ zh }) => zh)
    .filter(Boolean)
    .join("\n")
}

function normalizeForSearch(text: string) {
  return text.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ")
}

const SentenceReading = memo(function SentenceReading({ sentence }: { sentence: Sentence }) {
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
                <span className="eng-sentence-speaker" title={speaker.trim()}>
                  <strong>{speaker}</strong>
                  <span className="eng-sentence-speaker-separator">{separator}</span>
                </span>
              )}
              <span className="eng-sentence-utterance">{text}</span>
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
})

function SentencePracticeControl({
  sentence,
  request,
  record,
}: {
  sentence: Sentence
  request?: PracticeRequest
  record: SentencePractice["record"]
}) {
  const saving = request?.saving ?? false
  const date = sentence.lastPracticedAt ? new Date(sentence.lastPracticedAt) : null
  return (
    <div className="eng-sentence-practice">
      <button
        type="button"
        className="eng-sentence-practice-button"
        aria-disabled={saving}
        onClick={() => void record(sentence.id)}
      >
        <Check size={15} aria-hidden="true" />
        {saving ? "记录中" : request ? "重试记录" : "已练习"}{" "}
        <span aria-live="polite">{sentence.practiced ?? 0} 次</span>
      </button>
      {date && Number.isFinite(date.getTime()) && (
        <span className="eng-sentence-practice-time">
          最近练习{" "}
          <time dateTime={sentence.lastPracticedAt ?? undefined}>{practiceTime.format(date)}</time>
        </span>
      )}
    </div>
  )
}

function MarkChoices<Value extends SentenceMark | "">({
  choices,
  selected,
  saving = false,
  filterGroup = false,
  change,
}: {
  choices: readonly { value: Value; label: string }[]
  selected: Value
  saving?: boolean
  filterGroup?: boolean
  change: (value: Value) => void
}) {
  const name = useId()
  return (
    <div
      className={filterGroup ? "eng-sentence-filter" : "eng-sentence-marks"}
      role="radiogroup"
      aria-label={filterGroup ? "按句子标记筛选" : "学习标记"}
      aria-disabled={saving}
    >
      {choices.map(({ value, label }) => (
        <label
          key={value}
          className={filterGroup ? "eng-sentence-filter-option" : "eng-sentence-mark"}
        >
          <input
            type="radio"
            name={name}
            value={value}
            checked={selected === value}
            onChange={() => {
              if (!saving) change(value)
            }}
          />
          {label}
        </label>
      ))}
    </div>
  )
}

const SentenceCard = memo(function SentenceCard({
  context,
  item,
  selected,
  selectForPrint,
  pendingMark,
  saveMark,
  practiceRequest,
  recordPractice,
  onChoose,
}: {
  context: Context
  item: Sentence
  selected: boolean
  selectForPrint: (id: string, checked: boolean) => void
  pendingMark?: SentenceMark
  saveMark: SentenceMarks["save"]
  practiceRequest?: PracticeRequest
  recordPractice: SentencePractice["record"]
  onChoose: (change: EntryChange) => void
}) {
  return (
    <li className="eng-sentence-tile" data-selected={selected}>
      <label className="eng-sentence-select" title="选入打印">
        <input
          type="checkbox"
          aria-label={`选中打印 ${item.source.trim().replace(/\s+/g, " ").slice(0, 80)}`}
          checked={selected}
          onChange={(event) => selectForPrint(item.id, event.target.checked)}
        />
        <Check size={13} strokeWidth={2.5} aria-hidden="true" />
      </label>
      <SentenceReading sentence={item} />
      <div className="eng-sentence-tile-footer">
        <MarkChoices
          choices={markChoices}
          selected={pendingMark ?? item.mark}
          saving={pendingMark !== undefined}
          change={(mark) => void saveMark(item.id, "mark", mark)}
        />
        <div className="eng-sentence-footer-actions">
          <SentencePracticeControl
            sentence={item}
            request={practiceRequest}
            record={recordPractice}
          />
          <EntryMenu
            context={context}
            entry={item}
            label={`操作 ${item.source
              .trimStart()
              .split(/\r\n?|\n/, 1)[0]
              .slice(0, 80)
              .trimEnd()}`}
            onChoose={onChoose}
          />
        </div>
      </div>
    </li>
  )
})

export function SentenceBook({
  context,
  sentences,
  marks,
  practice,
  refresh,
  home,
}: {
  context: Context
  sentences: Sentence[]
  marks: SentenceMarks
  practice: SentencePractice
  refresh: () => Promise<void>
  home: () => void
}) {
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<SentenceMark | "">("")
  const [selected, setSelected] = useState(() => new Set<string>())
  const [operation, setOperation] = useState<EntryChange | "import">()
  const query = normalizeForSearch(search)
  const visible = useMemo(
    () =>
      sentences.filter((item) => {
        if (filter && item.mark !== filter) return false
        return (
          !query ||
          normalizeForSearch(item.source).includes(query) ||
          normalizeForSearch(translationOf(item)).includes(query)
        )
      }),
    [sentences, filter, query],
  )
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

  const selectForPrint = useCallback((id: string, checked: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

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
              <MarkChoices
                choices={filterChoices}
                selected={filter}
                change={setFilter}
                filterGroup
              />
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
            <SentenceCard
              key={item.id}
              context={context}
              item={item}
              selected={selected.has(item.id)}
              selectForPrint={selectForPrint}
              pendingMark={marks.pendingValue(item.id, "mark")}
              saveMark={marks.save}
              practiceRequest={practice.pending.get(item.id)}
              recordPractice={practice.record}
              onChoose={setOperation}
            />
          ))}
        </ul>
        {!visible.length && (
          <ListEmptyState
            title={sentences.length ? "没有找到符合当前条件的句子卡。" : "还没有句子卡"}
            description={
              sentences.length ? "可调整搜索词或筛选条件。" : "可点击「录入句子」添加想练习的英文。"
            }
          />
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
