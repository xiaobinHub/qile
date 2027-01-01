import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { Bookmark, ChevronRight, History, Plus, Search, X } from "lucide-react"
import { Input } from "@shared/components/ui/input"
import { Button, EmptyState, Loading, Retry, useScrollPosition } from "../ui"
import { bookTitle, dateLabel, totals, isbn13, type Book } from "./model"
import { ReadingDialog, type DialogStart } from "./dialog"
import { Report } from "./report"
import {
  BookLabel,
  Cover,
  EntryChoices,
  Summary,
  timelineTitle,
  useReading,
  type Shortcut,
} from "./shared"

const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "long", timeZone: "UTC" })

function group(books: Book[], length: number) {
  const groups = new Map<string, Book[]>()
  for (const book of books) {
    const key = book.date.slice(0, length)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(book)
  }
  return [...groups]
}

function TimelineDate({ date }: { date: string }) {
  const dayOfWeek = weekday.format(Date.parse(date))
  return (
    <time dateTime={date} aria-label={dateLabel(date) + " " + dayOfWeek}>
      <b>{date.slice(8)}</b>
      {dayOfWeek}
    </time>
  )
}

function countUpOverview(pane: HTMLElement, signal: AbortSignal) {
  // Count in the displayed unit, keeping the actual text in place for sizing and accessibility.
  const counters = Array.from(pane.querySelectorAll<HTMLElement>(".zrd-stat b"), (el) => {
    const text = el.textContent!
    const target = Number(text.replaceAll(",", ""))
    const digits = text.split(".")[1]?.length ?? 0
    const format = new Intl.NumberFormat("zh-CN", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })
    return { el, text, target, format }
  }).filter(({ target }) => target > 0)
  if (!counters.length) return

  return new Promise<void>((resolve) => {
    const start = performance.now()
    let frame: number
    const finish = () => {
      cancelAnimationFrame(frame)
      for (const { el } of counters) delete el.dataset.counting
      signal.removeEventListener("abort", finish)
      resolve()
    }
    function tick(now: number) {
      const t = Math.max(0, (now - start) / 720)
      if (t >= 1) return finish()
      const progress = 1 - (1 - t) ** 2
      for (const { el, text, target, format } of counters) {
        if (el.textContent !== text) return finish()
        const next = format.format(target * progress)
        if (el.dataset.counting !== next) el.dataset.counting = next
      }
      frame = requestAnimationFrame(tick)
    }
    signal.addEventListener("abort", finish)
    tick(start)
  })
}

function playReadingEntrance(pane: HTMLElement) {
  const motion = matchMedia("(prefers-reduced-motion: reduce)")
  if (motion.matches) return

  // Read positions before animating. Only stagger the visible rows, even on a long list.
  const bounds = pane.getBoundingClientRect()
  const visible: HTMLElement[] = []
  const parts = pane.querySelectorAll<HTMLElement>(
    ".zrd-month > header, .zrd-day, .zrd-day > .zrd-row",
  )
  for (const part of parts) {
    const rect = part.getBoundingClientRect()
    if (rect.top >= bounds.bottom) break
    if (rect.bottom > bounds.top) visible.push(part)
  }
  const controller = new AbortController()
  const { signal } = controller
  const countUp = countUpOverview(pane, signal)
  if (!visible.length && !countUp) return

  // A soft edge travels down each book without moving it away from the date marker.
  const edge = { maskImage: "linear-gradient(#000 40%, transparent 80%)", maskSize: "100% 250%" }
  const reveal = [
    { ...edge, opacity: 0, maskPosition: "0 100%" },
    { ...edge, opacity: 1, maskPosition: "0 0%" },
  ]
  let delay = 0
  const animations = visible.map((part) => {
    const row = part.classList.contains("zrd-row")
    const animation = part.animate(row ? reveal : [{ opacity: 0 }, { opacity: 1 }], {
      duration: row ? 320 : 180,
      delay,
      fill: "backwards",
      easing: "ease-out",
    })
    // The date and its first book start together. Continue the sequence across months.
    if (row) delay = Math.min(delay + 90, 630)
    return animation
  })

  const stop = () => {
    controller.abort()
    for (const animation of animations) animation.cancel()
    animations.length = 0
  }
  for (const event of ["pointerdown", "focusin", "scroll"]) {
    pane.addEventListener(event, stop, { signal })
  }
  motion.addEventListener("change", stop, { signal })
  void Promise.allSettled([countUp, ...animations.map((animation) => animation.finished)]).then(
    stop,
  )
  return stop
}

function TimelineMonth({
  month,
  books,
  open,
  matching,
  latest,
}: {
  month: string
  books: Book[]
  open: (d: DialogStart) => void
  matching: boolean
  latest: boolean
}) {
  return (
    <section className="zrd-month" data-latest={latest || undefined}>
      <header>
        <h3>
          <Bookmark aria-hidden="true" fill="currentColor" />
          {dateLabel(month)}
        </h3>
        <Summary value={totals(books)} prefix={matching ? "匹配" : undefined} />
      </header>
      {group(books, 10).map(([date, rows]) => (
        <div key={date} className="zrd-day">
          <TimelineDate date={date} />
          {rows.map((book) => (
            <div className="zrd-row" key={book.id}>
              <button
                type="button"
                className="zrd-open"
                data-book-id={book.id}
                onClick={(e) => open({ book, anchor: e.currentTarget })}
              >
                <Cover book={book} />
                <BookLabel book={book} showWords />
                {!!book.words && <ChevronRight aria-hidden="true" />}
              </button>
              {!book.words && (
                <Button
                  variant="ghost"
                  className="zrd-pending"
                  onClick={(e) => open({ book, anchor: e.currentTarget, edit: true })}
                >
                  {book.pendingWords ? "核对字数" : "补字数"}
                  <ChevronRight aria-hidden="true" />
                </Button>
              )}
            </div>
          ))}
        </div>
      ))}
    </section>
  )
}

export function ReadingPane({
  active,
  shortcut,
  clearShortcut,
  showPage,
  loading,
  error,
}: {
  active: boolean
  shortcut?: Shortcut
  clearShortcut: () => void
  showPage: () => void
  loading: boolean
  error?: string
}) {
  const { books, refresh, library } = useReading()
  const [dialog, setDialog] = useState<DialogStart>()
  const [month, setMonth] = useState("")
  const [search, setSearch] = useState("")
  const [searchOpen, setSearchOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const toolbar = useRef<HTMLElement>(null)
  const savedId = useRef<string | null>(null)
  const [recentId, setRecentId] = useState<string>()
  const selected =
    shortcut?.api === library && shortcut
      ? { entry: "order" as const, shortcut, anchor: shortcut.anchor }
      : dialog
  const scroll = useScrollPosition(active)
  const keyword = search.trim().toLowerCase()
  const list = useMemo(() => {
    const number = isbn13(keyword) || keyword.replace(/[\s\-‐‑–—－]/g, "")
    return group(
      books.filter(
        (b) =>
          (!month || b.date.startsWith(month)) &&
          (!recentId || recentId === b.id) &&
          (!keyword ||
            bookTitle(b).toLowerCase().includes(keyword) ||
            timelineTitle(b).toLowerCase().includes(keyword) ||
            (number && b.isbn.includes(number))),
      ),
      7,
    )
  }, [keyword, month, recentId, books])
  const empty = books.length === 0
  const visible = !empty || (!error && !loading)
  // A filter chip or the mobile search box can add a row above the sticky month.
  useLayoutEffect(() => {
    const bar = toolbar.current
    const pane = scroll.ref.current
    if (!active || !bar || !pane) return
    const measure = () => pane.style.setProperty("--zrd-toolbar-height", bar.offsetHeight + "px")
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [active, visible, scroll.ref])

  // Run on entry after the initial load, not on filter changes or background refreshes.
  useLayoutEffect(() => {
    const pane = scroll.ref.current
    if (active && !loading && pane && !savedId.current) return playReadingEntrance(pane)
  }, [active, loading, scroll.ref])

  useLayoutEffect(() => {
    const id = savedId.current
    const pane = scroll.ref.current
    if (!id || !active || !pane) return
    const row = pane.querySelector<HTMLElement>(`[data-book-id="${CSS.escape(id)}"]`)
    if (!row) return
    savedId.current = null
    row.scrollIntoView({ block: "nearest" })
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      row.animate([{ backgroundColor: "#fff3ba" }, { backgroundColor: "transparent" }], 400)
    }
  }, [active, books, scroll.ref])

  function filterMonth(value: string) {
    setMonth(value)
    setRecentId(undefined)
    scroll.reset()
  }
  function changeSearch(value: string) {
    setSearch(value)
    setRecentId(undefined)
    const pane = scroll.ref.current
    const report = pane?.querySelector<HTMLElement>(".zrd-report")
    if (pane && report && pane.scrollTop > report.offsetHeight) pane.scrollTop = report.offsetHeight
  }
  function close() {
    setDialog(undefined)
    clearShortcut()
  }
  function showSaved(item: Book) {
    close()
    savedId.current = item.id
    setSearch("")
    setSearchOpen(false)
    filterMonth("")
    if (shortcut) setRecentId(item.id)
    showPage()
  }
  return (
    <>
      <div ref={scroll.ref} onScroll={scroll.onScroll} className="zsd-scroll zrd-scroll">
        <div className="zrd-main">
          {error && <Retry message={error} onRetry={refresh} />}
          {loading && empty && (
            <div className="zrd-loading">
              <Loading label="正在读取阅读记录…" />
            </div>
          )}
          {visible && (
            <>
              <Report month={month} choose={filterMonth} />
              <header
                ref={toolbar}
                className="zrd-toolbar"
                data-searching={searchOpen || !!search || undefined}
              >
                <h2>
                  <History aria-hidden="true" />
                  阅读时间线
                </h2>
                {month && !empty && (
                  <button
                    className="zrd-filter"
                    type="button"
                    aria-label={`取消${dateLabel(month)}筛选`}
                    onClick={() => filterMonth("")}
                  >
                    {dateLabel(month)}
                    <X aria-hidden="true" />
                  </button>
                )}
                {!empty && (
                  <>
                    <Button
                      className="zrd-toggle-search"
                      variant="ghost"
                      size="icon"
                      aria-label={searchOpen || search ? "关闭搜索" : "展开搜索"}
                      aria-expanded={searchOpen || !!search}
                      onClick={() => {
                        if (searchOpen || search) {
                          setSearchOpen(false)
                          changeSearch("")
                        } else {
                          setSearchOpen(true)
                          requestAnimationFrame(() => input.current?.focus())
                        }
                      }}
                    >
                      {searchOpen || search ? <X /> : <Search />}
                    </Button>
                    <label className="zrd-search">
                      <Search aria-hidden="true" />
                      <Input
                        ref={input}
                        type="search"
                        aria-label="搜索阅读记录"
                        placeholder="书名或 ISBN"
                        value={search}
                        onChange={(e) => changeSearch(e.target.value)}
                      />
                    </label>
                  </>
                )}
                <Button className="zrd-add" onClick={(e) => setDialog({ anchor: e.currentTarget })}>
                  <Plus />
                  记一本
                </Button>
              </header>
              {empty ? (
                <div className="zrd-start">
                  <h3>记下读完的第一本书</h3>
                  <EntryChoices onChoose={(entry, anchor) => setDialog({ entry, anchor })} />
                </div>
              ) : (
                <>
                  {recentId && (
                    <div className="zsd-spread">
                      <strong>刚从订单记下的书</strong>
                      <Button variant="link" onClick={() => filterMonth("")}>
                        查看全部
                      </Button>
                    </div>
                  )}
                  {!list.length && !loading && !error && (
                    <EmptyState
                      title={
                        keyword
                          ? `${month ? dateLabel(month) : ""}未找到「${search.trim()}」`
                          : "这个月还没有阅读记录"
                      }
                    >
                      <Button
                        variant="outline"
                        onClick={() => (month ? filterMonth("") : changeSearch(""))}
                      >
                        {month ? (keyword ? "在全部月份搜索" : "查看全部月份") : "清空搜索"}
                      </Button>
                      {month && keyword && (
                        <Button
                          variant="link"
                          onClick={() => {
                            setSearch("")
                            filterMonth("")
                          }}
                        >
                          清除全部筛选
                        </Button>
                      )}
                    </EmptyState>
                  )}
                  {list.map(([key, items], index) => (
                    <TimelineMonth
                      key={key}
                      month={key}
                      books={items}
                      open={setDialog}
                      matching={!!keyword}
                      latest={index === 0}
                    />
                  ))}
                </>
              )}
            </>
          )}
        </div>
      </div>
      {selected && <ReadingDialog start={selected} close={close} showSaved={showSaved} />}
    </>
  )
}
