import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Plus, Printer, Search } from "lucide-react"
import { Switch } from "@shared/components/ui/switch"
import { EntryDialog } from "./entry-dialog"
import type { useEntryField } from "./entry-field"
import { EntryMenu, type EntryChange } from "./entry-menu"
import { useListPosition, type WorkspaceViewport } from "./list-position"
import { ListEmptyState } from "./list-empty-state"
import { PageHeading } from "./page-heading"
import { invoke, operationId, wordKey, type Context, type Word } from "./shared"
import { defaultSheet } from "./word-sheet-options"
import "./words.css"

const WordPrint = lazy(() => import("./word-print"))
const WordDetail = lazy(() => import("./word-detail"))

const wordSkills = [
  { key: "canRead", label: "会读" },
  { key: "canWrite", label: "会写" },
] as const
export type WordSkill = (typeof wordSkills)[number]["key"]
type WordSkills = ReturnType<typeof useEntryField<Word, WordSkill>>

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

const WordSkillSwitch = memo(function WordSkillSwitch({
  id,
  skill,
  label,
  checked,
  pending,
  save,
}: {
  id: string
  skill: WordSkill
  label: string
  checked: boolean
  pending: boolean
  save: WordSkills["save"]
}) {
  return (
    <Switch
      className="cursor-pointer align-middle after:-inset-y-3.5 aria-disabled:cursor-wait aria-disabled:opacity-60"
      aria-label={label}
      checked={checked}
      aria-disabled={pending}
      onCheckedChange={(value) => void save(id, skill, value)}
    />
  )
})

export function Words({
  context,
  words,
  skills,
  recordPrint,
  refresh,
  viewport,
  openImport,
  home,
}: {
  context: Context
  words: Word[]
  skills: WordSkills
  recordPrint: (ids: string[]) => void
  refresh: () => Promise<void>
  viewport: WorkspaceViewport
  openImport: () => void
  home: () => void
}) {
  const [search, setSearch] = useState("")
  const [skillFilters, setSkillFilters] = useState({ canRead: "", canWrite: "" })
  const [selected, setSelected] = useState(new Set<string>())
  const [sheet, setSheet] = useState<string[]>()
  const [sheetOptions, setSheetOptions] = useState(defaultSheet)
  const [operation, setOperation] = useState<EntryChange>()
  const [detailId, setDetailId] = useState<string>()
  // Last choice persists so a child who hides answers for self-testing keeps them hidden.
  const [showGloss, setShowGloss] = useState(
    () => localStorage.getItem("english-learning:show-translation") !== "0",
  )
  const wordsRef = useRef(words)
  wordsRef.current = words
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      if (ticks > 60) {
        clearInterval(timer)
        return
      }
      if (document.hidden || context.signal.aborted) return
      const rows = wordsRef.current
      if (rows.length && rows.every((word) => word.phonetic && word.gloss)) {
        clearInterval(timer)
        return
      }
      void refreshRef.current()
    }, 5000)
    return () => clearInterval(timer)
  }, [context.signal])
  const detail = detailId ? words.find((word) => word.id === detailId) : undefined
  const returnId = useRef("")
  const listViewport = useRef<HTMLDivElement>(null)
  const { captureListPosition, headingRef } = useListPosition(
    viewport,
    !!sheet || !!detail,
    listViewport,
  )
  useLayoutEffect(() => {
    if (detail || !returnId.current) return
    const target = listViewport.current?.querySelector<HTMLButtonElement>(
      `[data-entry="${CSS.escape(returnId.current)}"]`,
    )
    target?.focus({ preventScroll: true })
    returnId.current = ""
  }, [detail])
  const query = search.trim().toLowerCase()
  const visible = useMemo(
    () =>
      words.filter(
        (word) =>
          word.source.toLowerCase().includes(query) &&
          wordSkills.every(
            ({ key }) => !skillFilters[key] || word[key] === (skillFilters[key] === "yes"),
          ),
      ),
    [words, query, skillFilters],
  )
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
  const checked = visible.filter((word) => selected.has(word.id)).length
  const chosen = words.filter((word) => selected.has(word.id))

  function select(ids: string[], checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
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
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </label>
                <div className="elw-skill-filters">
                  {wordSkills.map(({ key, label }) => (
                    <label key={key} className="elw-skill-filter">
                      <span>{label}</span>
                      <select
                        aria-label={`按${label}筛选`}
                        value={skillFilters[key]}
                        onChange={(event) => {
                          const value = event.target.value
                          setSkillFilters((previous) => ({ ...previous, [key]: value }))
                        }}
                      >
                        <option value="">全部</option>
                        <option value="yes">是</option>
                        <option value="no">否</option>
                      </select>
                    </label>
                  ))}
                </div>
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
            >
              <table className="elw-table">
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
                    <th scope="col" className="elw-phonetic">
                      音标
                    </th>
                    {showGloss && <th scope="col" className="elw-gloss">中文翻译</th>}
                    {wordSkills.map(({ key, label }) => (
                      <th key={key} scope="col" className="elw-skill-column">
                        {label}
                      </th>
                    ))}
                    <th scope="col" className="elw-print-count">
                      打印次数
                    </th>
                    <th scope="col" className="elw-menu-column">
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((word) => (
                    <tr key={word.id} data-selected={selected.has(word.id)}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`选中 ${word.source}`}
                          checked={selected.has(word.id)}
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
                          onClick={() => {
                            captureListPosition()
                            returnId.current = word.id
                            setDetailId(word.id)
                          }}
                        >
                          {word.source}
                        </button>
                        <div className="elw-word-stack">
                          {word.phonetic && (
                            <span className="elw-stack-phonetic" lang="en">{word.phonetic}</span>
                          )}
                          {showGloss && word.gloss && (
                            <span className="elw-stack-gloss">{word.gloss}</span>
                          )}
                        </div>
                      </td>
                      <td className="elw-phonetic" lang="en">
                        {word.phonetic}
                      </td>
                      {showGloss && <td className="elw-gloss">{word.gloss}</td>}
                      {wordSkills.map(({ key, label }) => {
                        const pending = skills.pendingValue(word.id, key)
                        return (
                          <td key={key}>
                            <WordSkillSwitch
                              id={word.id}
                              skill={key}
                              label={`${label} ${word.source}`}
                              checked={pending ?? word[key]}
                              pending={pending !== undefined}
                              save={skills.save}
                            />
                          </td>
                        )
                      })}
                      <td className="elw-print-count">{word.printed ?? 0}</td>
                      <td className="elw-menu-column">
                        <EntryMenu
                          context={context}
                          entry={word}
                          label={`操作 ${word.source}`}
                          onChoose={setOperation}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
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
