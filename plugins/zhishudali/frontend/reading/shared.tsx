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
  refresh: () => void
  open: (shortcut: Shortcut) => void
} | null>(null)
export const useReading = () => useContext(ReadingContext)!

export function Cover({ book }: { book: Pick<CatalogBook, "title" | "cover"> }) {
  const [failed, setFailed] = useState("")
  const url = book.cover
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
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(url)}
        />
      ) : (
        <span>{book.title.slice(0, 12) || "封面"}</span>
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
}: {
  onChoose: (entry: Entry, anchor: HTMLElement) => void
}) {
  const { library } = useReading()
  const options = [
    [
      "order",
      LibraryBig,
      "从我的订单选",
      library ? "从借阅单中选一本读完的书" : "请先连接图书馆读者证",
    ],
    ["manual", NotebookPen, "手工创建", "填写图书信息，可按 ISBN 查找"],
  ] as const
  return (
    <div className="zrd-choices">
      {options.map(([id, Icon, label, desc]) => (
        <Button
          key={id}
          variant="outline"
          className="zrd-choice"
          disabled={id === "order" && !library}
          onClick={(e) => onChoose(id, e.currentTarget)}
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

export function BookLabel({ book, showWords = false }: { book: CatalogBook; showWords?: boolean }) {
  const isbn = book.title && book.isbn
  const words = showWords && book.words ? exact(book.words) : ""
  return (
    <span className="zrd-copy">
      <strong>{bookTitle(book) || (book.isbn ? `ISBN ${book.isbn}` : "未提供书名")}</strong>
      {(isbn || words) && (
        <small>
          {isbn && <span>ISBN {isbn}</span>}
          {words && <span>{words}</span>}
        </small>
      )}
    </span>
  )
}
