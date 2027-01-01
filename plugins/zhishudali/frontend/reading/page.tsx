import { useMemo, useState } from "react"
import { ChevronRight, History, Plus, Search } from "lucide-react"
import { Input } from "@shared/components/ui/input"
import { Button, EmptyState, Loading, Retry, useScrollPosition } from "../ui"
import { bookTitle, dateLabel, totals, isbn13, type Book } from "./model"
import { ReadingDialog, type DialogStart } from "./dialog"
import { Report } from "./report"
import { BookLabel, Cover, EntryChoices, Summary, useReading, type Shortcut } from "./shared"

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

function TimelineMonth({
  month,
  books,
  open,
}: {
  month: string
  books: Book[]
  open: (d: DialogStart) => void
}) {
  return (
    <section className="zrd-month">
      <header>
        <h3>{dateLabel(month)}</h3>
        <Summary value={totals(books)} />
      </header>
      {group(books, 10).map(([date, rows]) => (
        <div key={date} className="zrd-day">
          <TimelineDate date={date} />
          {rows.map((book) => (
            <div className="zrd-row" key={book.id}>
              <button
                type="button"
                className="zrd-open"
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
  const [recentId, setRecentId] = useState<string>()
  const selected =
    shortcut?.api === library && shortcut
      ? { entry: "order" as const, shortcut, anchor: shortcut.anchor }
      : dialog
  const scroll = useScrollPosition(active)
  const list = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    const number = isbn13(keyword) || keyword.replace(/[\s\-‐‑–—－]/g, "")
    return group(
      books.filter(
        (b) =>
          (!month || b.date.startsWith(month)) &&
          (!recentId || recentId === b.id) &&
          (!keyword ||
            bookTitle(b).toLowerCase().includes(keyword) ||
            (number && b.isbn.includes(number))),
      ),
      7,
    )
  }, [search, month, recentId, books])
  function filterMonth(value: string) {
    setSearch("")
    setMonth(value)
    setRecentId(undefined)
    scroll.reset()
  }
  function close() {
    setDialog(undefined)
    clearShortcut()
  }
  function showSaved(item: Book) {
    close()
    filterMonth("")
    if (shortcut) setRecentId(item.id)
    showPage()
  }
  const empty = books.length === 0
  return (
    <>
      <div ref={scroll.ref} onScroll={scroll.onScroll} className="zsd-scroll zrd-scroll">
        <div className="zrd-main">
          {error && <Retry message={error} onRetry={refresh} />}
          {loading && empty && <Loading label="正在读取阅读记录…" />}
          {(!empty || (!error && !loading)) && (
            <>
              <Report month={month} choose={filterMonth} />
              <header className="zrd-toolbar">
                <h2>
                  <History aria-hidden="true" />
                  阅读时间线
                </h2>
                {!empty && (
                  <label className="zrd-search">
                    <Search aria-hidden="true" />
                    <Input
                      type="search"
                      aria-label="搜索阅读记录"
                      placeholder="书名或 ISBN"
                      value={search}
                      onChange={(e) => {
                        setSearch(e.target.value)
                        setRecentId(undefined)
                      }}
                    />
                  </label>
                )}
                <Button onClick={(e) => setDialog({ anchor: e.currentTarget })}>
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
                  {!list.length && !loading && (
                    <EmptyState
                      title={month && !search ? "这个月还没有阅读记录" : "没有符合条件的书"}
                    >
                      <Button variant="outline" onClick={() => filterMonth("")}>
                        清除筛选
                      </Button>
                    </EmptyState>
                  )}
                  {list.map(([key, items]) => (
                    <TimelineMonth key={key} month={key} books={items} open={setDialog} />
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
