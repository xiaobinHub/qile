import { createContext, useContext, useState } from "react"
import { ChevronRight, LibraryBig, NotebookPen } from "lucide-react"
import type { LibraryApi } from "../api"
import type { LibraryOrder } from "../types"
import { Button } from "../ui"
import { type Book, type CatalogBook, type Totals, bookTitle, exact, totalLabel } from "./model"

export type Entry = "order" | "manual"
export type Shortcut = { order: LibraryOrder; anchor: HTMLElement; api: LibraryApi }
export const ReadingContext = createContext<{
  api: LibraryApi
  library?: LibraryApi
  bindingRevision?: number
  setOrdersActive: (active: boolean) => void
  books: Book[]
  connectLibrary: () => void
  refresh: () => void
  open: (shortcut: Shortcut) => void
} | null>(null)
export const useReading = () => useContext(ReadingContext)!

function shortTitle(title: string) {
  return title.replace(/\s*\[专著\]\s*$/, "") || title
}

export function Cover({
  book,
  decorative = false,
}: {
  book: Pick<CatalogBook, "title" | "cover">
  decorative?: boolean
}) {
  const [failed, setFailed] = useState("")
  const url = book.cover
  if (decorative && (!url || url === failed)) return null
  return (
    <span
      className="zrd-cover"
      data-tone={(book.title.charCodeAt(0) + book.title.length || 0) % 4}
      aria-hidden="true"
    >
      {url && url !== failed ? (
        <img
          src={url}
          alt=""
          loading={decorative ? "eager" : "lazy"}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(url)}
        />
      ) : (
        <span>{shortTitle(book.title).slice(0, 12) || "封面"}</span>
      )}
    </span>
  )
}

export function Summary({ value, prefix }: { value: Totals; prefix?: string }) {
  return (
    <div className="zrd-summary">
      <span>
        {prefix} <b>{value.count}</b> 本
      </span>
      <span>{totalLabel(value, true)}</span>
      {value.missing > 0 && value.missing < value.count && (
        <span className="zrd-pending">{value.missing} 本待补</span>
      )}
    </div>
  )
}

export function EntryChoices({
  onChoose,
  onClose,
}: {
  onChoose: (entry: Entry, anchor: HTMLElement) => void
  onClose?: () => void
}) {
  const { library, connectLibrary } = useReading()
  const options = [
    ["order", LibraryBig, "从我的订单选", library ? "从已借阅图书中选择" : "先连接图书馆读者证"],
    ["manual", NotebookPen, "扫码或手工录入", "扫描条码或者手工填写"],
  ] as const
  return (
    <div className="zrd-choices">
      {options.map(([id, Icon, label, desc]) => (
        <Button
          key={id}
          variant="outline"
          className="zrd-choice"
          onClick={(e) => {
            if (id === "order" && !library) {
              onClose?.()
              connectLibrary()
            } else onChoose(id, e.currentTarget)
          }}
        >
          <Icon />
          <span>
            {label}
            <small>{desc}</small>
          </span>
          <ChevronRight />
        </Button>
      ))}
    </div>
  )
}

export function timelineTitle(book: CatalogBook) {
  return bookTitle({ title: shortTitle(book.title), volume: book.volume })
}

export function BookLabel({ book, showWords = false }: { book: CatalogBook; showWords?: boolean }) {
  const isbn = book.title && book.isbn
  const words = showWords && book.words ? exact(book.words) : ""
  const title = showWords ? timelineTitle(book) : bookTitle(book)
  return (
    <span className="zrd-copy">
      <strong>{title || (book.isbn ? `ISBN ${book.isbn}` : "未提供书名")}</strong>
      {(isbn || words) && (
        <small>
          {words && <span className="zrd-row-words">{words}</span>}
          {isbn && <span>ISBN {isbn}</span>}
        </small>
      )}
    </span>
  )
}
