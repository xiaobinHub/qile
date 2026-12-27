import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { Plus, Printer, Search } from "lucide-react"
import { Switch } from "@shared/components/ui/switch"
import { EntryDialog } from "./entry-dialog"
import type { useEntryField } from "./entry-field"
import { EntryMenu, type EntryChange } from "./entry-menu"
import { useListPosition, type WorkspaceViewport } from "./list-position"
import { ListEmptyState } from "./list-empty-state"
import { PageHeading } from "./page-heading"
import {
  invoke,
  operationId,
  wordKey,
  wordStatuses,
  type Context,
  type Word,
  type WordStatus,
} from "./shared"
import { defaultSheet } from "./word-sheet-options"
import { useWordListWindow } from "./word-list-window"
import "./words.css"

const WordPrint = lazy(() => import("./word-print"))
const WordDetail = lazy(() => import("./word-detail"))

type WordMarks = ReturnType<typeof useEntryField<Word, "mark">>
const statusFilters = ["全部", ...wordStatuses] as const
type StatusFilter = (typeof statusFilters)[number]

export function useWordPrintRecords(context: Context, refresh: () => Promise<void>) {
  const queue = useRef<{ ids: string[]; operationId: string }[]>([])
  const saving = useRef(false)
  const [error, setError] = useState("")

  const flush = useCallback(async () => {
    const pending = queue.current
    if (saving.current || !pending.length || context.signal.aborted) return
    saving.current = true
    setError("")
    let saved = false
    try {
      while (pending.length && !context.signal.aborted) {
        await invoke(context, "wordbook-print", pending[0])
        pending.shift()
        saved = true
      }
    } catch {
      if (!context.signal.aborted) setError("打印次数暂未确认。")
    } finally {
      saving.current = false
      if (saved && !context.signal.aborted) await refresh()
    }
  }, [context, refresh])

  function record(ids: string[]) {
    if (!ids.length || context.signal.aborted) return
    // Keep the same operation ID until its record is confirmed.
    queue.current.push({ ids, operationId: operationId() })
    void flush()
  }

  return { record, error, retry: flush }
}

function StatusChoices<Value extends StatusFilter>({
  label,
  className,
  choices,
  selected,
  saving = false,
  change,
}: {
  label: string
  className: string
  choices: readonly Value[]
  selected: Value
  saving?: boolean
  change: (value: Value) => void
}) {
  const name = useId()
  return (
    <div className={className} role="radiogroup" aria-label={label} aria-disabled={saving}>
      {choices.map((choice) => (
        <label key={choice} className="elw-status-option">
          <input
            type="radio"
            name={name}
            value={choice}
            checked={selected === choice}
            disabled={saving}
            onChange={() => change(choice)}
          />
          {choice}
        </label>
      ))}
    </div>
  )
}

const WordStatusChoices = memo(function WordStatusChoices({
  id,
  source,
  mark,
  pending,
  save,
}: {
  id: string
  source: string
  mark: WordStatus
  pending: WordStatus | undefined
  save: WordMarks["save"]
}) {
  return (
    <StatusChoices
      label={`状态 ${source}`}
      className="elw-row-status"
      choices={wordStatuses}
      selected={pending ?? mark}
      saving={pending !== undefined}
      change={(status) => void save(id, "mark", status)}
    />
  )
})

const WordRow = memo(function WordRow({
  context,
  word,
  index,
  selected,
  showGloss,
  pending,
  save,
  select,
  open,
  onChoose,
}: {
  context: Context
  word: Word
  index: number
  selected: boolean
  showGloss: boolean
  pending: WordStatus | undefined
  save: WordMarks["save"]
  select: (ids: string[], checked: boolean) => void
  open: (id: string) => void
  onChoose: (change: EntryChange) => void
}) {
  return (
    <tr aria-rowindex={index + 2} data-word-id={word.id} data-selected={selected}>
      <td>
        <input
          type="checkbox"
          aria-label={`选中 ${word.source}`}
          checked={selected}
          onChange={(event) => select([word.id], event.target.checked)}
        />
      </td>
      <td>
        <button
          type="button"
          className="elw-spelling"
          lang="en"
          data-entry={word.id}
          title="查看有道词典释义与发音"
          onClick={() => open(word.id)}
        >
          <span className="elw-spelling-text">{word.source}</span>
        </button>
        {showGloss && word.gloss && <div className="elw-stack-gloss">{word.gloss}</div>}
      </td>
      <td className={showGloss ? "elw-gloss" : "elw-gloss-space"} aria-hidden={!showGloss}>
        {showGloss && <div className="elw-gloss-text">{word.gloss}</div>}
      </td>
      <td className="elw-status-column">
        <WordStatusChoices
          id={word.id}
          source={word.source}
          mark={word.mark}
          pending={pending}
          save={save}
        />
      </td>
      <td className="elw-print-count">{word.printed ?? 0}</td>
      <td className="elw-menu-column">
        <EntryMenu context={context} entry={word} label={`操作 ${word.source}`} onChoose={onChoose} />
      </td>
    </tr>
  )
})

function WordRowSpace({ rows }: { rows: number }) {
  return (
    <tr aria-hidden="true" style={{ height: `calc(var(--elw-table-row-height) * ${rows})` }} />
  )
}

export function Words({
  context,
  words,
  marks,
  recordPrint,
  refresh,
  viewport,
  openImport,
  home,
}: {
  context: Context
  words: Word[]
  marks: WordMarks
  recordPrint: (ids: string[]) => void
  refresh: () => Promise<void>
  viewport: WorkspaceViewport
  openImport: () => void
  home: () => void
}) {
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("全部")
  const [selected, setSelected] = useState(new Set<string>())
  const [sheet, setSheet] = useState<string[]>()
  const [sheetOptions, setSheetOptions] = useState(defaultSheet)
  const [operation, setOperation] = useState<EntryChange>()
  const [detailId, setDetailId] = useState<string>()
  const [focusedId, setFocusedId] = useState<string>()
  // Last choice persists so a child who hides answers for self-testing keeps them hidden.
  const [showGloss, setShowGloss] = useState(
    () => localStorage.getItem("english-learning:show-translation") !== "0",
  )
  const listViewport = useRef<HTMLDivElement>(null)
  const lastScroll = useRef(-Infinity)
  // A blank gloss can be final. Only pending work across the loaded pages
  // drives refreshes, and a delayed retry shouldn't poll every five seconds.
  const pollAfter = useMemo(
    () => words.reduce((delay, word) => Math.min(delay, word.glossPollAfter ?? Infinity), Infinity),
    [words],
  )
  const pollUntil = useRef(0)
  useEffect(() => {
    if (!Number.isFinite(pollAfter)) {
      pollUntil.current = 0
      return
    }
    pollUntil.current ||= performance.now() + 300_000
    let cancelled = false
    let timer = setTimeout(poll, pollAfter * 1000)
    async function poll() {
      if (cancelled || context.signal.aborted || performance.now() > pollUntil.current) return
      if (
        document.hidden ||
        !context.isActive() ||
        !listViewport.current ||
        performance.now() - lastScroll.current < 350
      ) {
        timer = setTimeout(poll, 5000)
      } else {
        await refresh()
        if (!cancelled) timer = setTimeout(poll, pollAfter * 1000)
      }
    }
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [context, pollAfter, refresh])
  const detail = detailId ? words.find((word) => word.id === detailId) : undefined
  const returnId = useRef("")
  const { captureListPosition, headingRef } = useListPosition(
    viewport,
    !!sheet || !!detail,
    listViewport,
  )
  const query = search.trim().toLowerCase()
  const visible = useMemo(
    () =>
      words.filter(
        (word) =>
          word.source.toLowerCase().includes(query) &&
          (statusFilter === "全部" || word.mark === statusFilter),
      ),
    [words, query, statusFilter],
  )
  const { windowed, start, end, measureRow, reset } = useWordListWindow(
    listViewport,
    visible.length,
    !sheet && !detail,
    lastScroll,
  )
  const checked = useMemo(
    () => visible.filter((word) => selected.has(word.id)).length,
    [visible, selected],
  )
  const chosen = useMemo(() => words.filter((word) => selected.has(word.id)), [words, selected])
  const select = useCallback((ids: string[], checked: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }, [])
  const openWord = useCallback(
    (id: string) => {
      captureListPosition()
      returnId.current = id
      setDetailId(id)
    },
    [captureListPosition],
  )
  useLayoutEffect(() => {
    if (detail || !returnId.current) return
    const target = listViewport.current?.querySelector<HTMLButtonElement>(
      `[data-entry="${CSS.escape(returnId.current)}"]`,
    )
    target?.focus({ preventScroll: true })
    returnId.current = ""
  }, [detail])
  if (detail) {
    return (
      <Suspense
        fallback={
          <p className="elw-empty" role="status">
            正在打开词条…
          </p>
        }
      >
        <WordDetail
          context={context}
          word={detail}
          words={visible}
          refresh={refresh}
          choose={setDetailId}
          back={() => setDetailId(undefined)}
        />
      </Suspense>
    )
  }
  const glossColumn = showGloss ? "elw-gloss" : "elw-gloss-space"

  const indices = Array.from({ length: end - start }, (_, offset) => start + offset)
  const retainedId = operation?.entry.id ?? (returnId.current || focusedId)
  const retainedIndex = windowed && retainedId
    ? visible.findIndex((word) => word.id === retainedId)
    : -1
  if (retainedIndex >= 0 && retainedIndex < start) indices.unshift(retainedIndex)
  if (retainedIndex >= end) indices.push(retainedIndex)
  const rows: ReactNode[] = []
  let nextIndex = 0
  for (const index of indices) {
    if (index > nextIndex) rows.push(<WordRowSpace key={`space-${index}`} rows={index - nextIndex} />)
    const word = visible[index]
    rows.push(
      <WordRow
        key={word.id}
        context={context}
        word={word}
        index={index}
        selected={selected.has(word.id)}
        showGloss={showGloss}
        pending={marks.pendingValue(word.id, "mark")}
        save={marks.save}
        select={select}
        open={openWord}
        onChoose={setOperation}
      />,
    )
    nextIndex = index + 1
  }
  if (nextIndex < visible.length) {
    rows.push(<WordRowSpace key="space-end" rows={visible.length - nextIndex} />)
  }

  function rememberFocus(target: EventTarget) {
    if (!windowed || !(target instanceof Element)) return
    const id = target.closest<HTMLTableRowElement>("tr[data-word-id]")?.dataset.wordId
    if (id) setFocusedId(id)
  }
  return (
    <section className={`english-learning elw ${sheet ? "elw-sheet-page" : "elw-wordbook"}`}>
      {sheet ? (
        <>
          <PageHeading
            title="字帖预览"
            back={{ label: "返回单词书", onClick: () => setSheet(undefined) }}
            headingRef={headingRef}
          />
          <div className="elw-body">
            <Suspense
              fallback={
                <p className="elw-empty" role="status">
                  正在打开字帖…
                </p>
              }
            >
              <WordPrint
                context={context}
                words={sheet}
                options={sheetOptions}
                onOptionsChange={setSheetOptions}
                onPrintRequested={(draft) => {
                  const printed = new Set(draft.map(wordKey))
                  recordPrint(
                    words.filter((word) => printed.has(wordKey(word.source))).map(({ id }) => id),
                  )
                }}
              />
            </Suspense>
          </div>
        </>
      ) : (
        <>
          <PageHeading
            title="单词书"
            count={
              visible.length === words.length
                ? `共 ${words.length} 个单词`
                : `${visible.length} / ${words.length} 个单词`
            }
            back={{ label: "返回英语学习", onClick: home }}
            headingRef={headingRef}
            actions={
              <button type="button" onClick={openImport}>
                <Plus size={17} aria-hidden="true" /> 批量录入
              </button>
            }
          />
          <div className="elw-body">
            <div className="elw-toolbar">
              <div className="elw-filters">
                <label className="elw-search">
                  <Search size={17} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="搜索单词"
                    placeholder="搜索单词"
                    value={search}
                    onChange={(event) => {
                      reset()
                      setSearch(event.target.value)
                    }}
                  />
                </label>
                <StatusChoices
                  label="按状态筛选"
                  className="elw-status-filter"
                  choices={statusFilters}
                  selected={statusFilter}
                  change={(status) => {
                    reset()
                    setStatusFilter(status)
                  }}
                />
              </div>
              <label className="elw-gloss-toggle">
                <Switch
                  className="cursor-pointer"
                  aria-label="显示中文翻译"
                  checked={showGloss}
                  onCheckedChange={(value) => {
                    setShowGloss(value)
                    localStorage.setItem("english-learning:show-translation", value ? "1" : "0")
                  }}
                />
                <span>显示中文翻译</span>
              </label>
              <div className="elw-actions">
                {chosen.length > 0 && <span className="elw-muted">已选 {chosen.length} 个</span>}
                {chosen.length > 0 && (
                  <button type="button" className="elw-link" onClick={() => setSelected(new Set())}>
                    清空
                  </button>
                )}
                <button
                  type="button"
                  className="elw-primary"
                  disabled={!chosen.length}
                  onClick={() => {
                    captureListPosition()
                    setSheet(chosen.map((word) => word.source))
                  }}
                >
                  <Printer size={16} /> 生成字帖
                </button>
              </div>
            </div>
            <div
              className="elw-word-scroll"
              ref={listViewport}
              role="region"
              aria-label="单词列表"
              tabIndex={0}
              data-windowed={windowed}
              onFocusCapture={(event) => rememberFocus(event.target)}
              onPointerDownCapture={(event) => {
                if (event.target instanceof Element && event.target.closest(".eng-entry-menu")) {
                  rememberFocus(event.target)
                }
              }}
            >
              {windowed && <span className="elw-row-metric" ref={measureRow} aria-hidden="true" />}
              <table className="elw-table" aria-rowcount={windowed ? visible.length + 1 : undefined}>
                <thead>
                  <tr>
                    <th scope="col">
                      <input
                        type="checkbox"
                        aria-label="全选当前结果"
                        disabled={!visible.length}
                        checked={checked > 0 && checked === visible.length}
                        ref={(input) => {
                          if (input) input.indeterminate = checked > 0 && checked < visible.length
                        }}
                        onChange={(event) =>
                          select(
                            visible.map((word) => word.id),
                            event.target.checked,
                          )
                        }
                      />
                    </th>
                    <th scope="col" className="elw-word-column">单词</th>
                    {/* Reserve the translation space in both visibility states. */}
                    <th scope="col" className={glossColumn} aria-hidden={!showGloss}>
                      {showGloss && "中文翻译"}
                    </th>
                    <th scope="col" className="elw-status-column">状态</th>
                    <th scope="col" className="elw-print-count">
                      打印次数
                    </th>
                    <th scope="col" className="elw-menu-column">
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>{rows}</tbody>
              </table>
              {!visible.length && (
                <ListEmptyState
                  title={words.length ? "没有符合条件的单词。" : "还没有单词"}
                  description={
                    words.length
                      ? "可调整搜索词或筛选条件。"
                      : "可点击「批量录入」一次添加多个单词。"
                  }
                />
              )}
            </div>
          </div>
          {operation && (
            <EntryDialog
              context={context}
              kind="word"
              change={operation}
              close={() => setOperation(undefined)}
              saved={async () => {
                if (operation.action === "delete") select([operation.entry.id], false)
                await refresh()
              }}
            />
          )}
        </>
      )}
    </section>
  )
}
