import { newOperationId, RequestError, type LibraryApi } from "../api"
import { displayVolume } from "../library-model"
import type { LibraryOrder, OrderedBook } from "../types"

export type CatalogBook = {
  title: string
  author: string
  publisher: string
  year: string
  volume: string
  isbn: string
  pages: number | null
  words: number | null
  cover: string
}

export type Book = CatalogBook & {
  id: string
  revision: number
  date: string
  recordId: string
  pendingWords: number | null
  source: "order" | "isbn" | "manual"
  wordSource: "" | "web" | "manual" | "verified"
}

export type Draft = Book & {
  amount: string
  typedTitle?: string
  distinct?: boolean
  candidates?: { items: CatalogBook[]; refresh: boolean }
  busy?: "lookup" | "cover" | "save"
  bookIsbn: string
  matched?: boolean
  orderRow?: string
}

export function today() {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
}

export function dateLabel(date: string) {
  const [year, month, day] = date.split("-")
  return `${year} 年 ${Number(month)} 月` + (day ? ` ${Number(day)} 日` : "")
}

export function isbn13(value = "") {
  let code = value.toUpperCase().replace(/[\s\-‐‑–—－]/g, "")
  if (/^\d{9}[\dX]$/.test(code)) {
    const sum = [...code].reduce((s, c, i) => s + (10 - i) * (c === "X" ? 10 : Number(c)), 0)
    if (sum % 11) return ""
    code = "978" + code.slice(0, 9)
  } else if (!/^97[89]\d{10}$/.test(code)) return ""
  const weight = [...code.slice(0, 12)].reduce((s, c, i) => s + Number(c) * (i % 2 ? 3 : 1), 0)
  const full = code.slice(0, 12) + ((10 - (weight % 10)) % 10)
  return code.length === 12 || code === full ? full : ""
}

function fold(text: string) {
  return text.normalize("NFKC").replace(/\s/g, "").toLowerCase()
}

type Title = Pick<CatalogBook, "title" | "volume">

export function bookTitle({ title, volume }: Title) {
  return volume && !title.replace(/\s*[）)]$/, "").endsWith(volume) ? `${title} · ${volume}` : title
}

// Retain the book's separate volume identity for deduplication, with just one title input.
export function titleChange(typedTitle: string, previous: Title) {
  const text = typedTitle.trim()
  const match =
    /^(.*?\S)\s*(?:·\s*|[（(]\s*)?((?:[上中下]|第\s*[0-9一二三四五六七八九十百]+)\s*[册卷部篇])\s*[）)]?$/.exec(
      text,
    )
  if (match) return { typedTitle, title: text, volume: match[2] }
  const suffix = text.lastIndexOf(" · ")
  if (suffix > 0 && previous.volume && text.slice(suffix + 3) === previous.volume)
    return { typedTitle, title: text.slice(0, suffix), volume: previous.volume }
  return { typedTitle, title: text, volume: "" }
}

export function sameBook(a: Book, b: Book) {
  if (a.id === b.id || fold(a.volume) !== fold(b.volume)) return false
  const left = isbn13(a.isbn),
    right = isbn13(b.isbn)
  return left && right ? left === right : !!a.recordId && a.recordId === b.recordId
}

export function similarBook(a: Book, b: Book) {
  if (a.id === b.id || (isbn13(a.isbn) && isbn13(b.isbn)) || (a.recordId && b.recordId))
    return false
  return (
    a.title.trim() &&
    fold(a.title) === fold(b.title) &&
    fold(a.volume) === fold(b.volume) &&
    (["author", "publisher"] as const).every((k) => !a[k] || !b[k] || fold(a[k]) === fold(b[k]))
  )
}

export const newBookId = () => newOperationId().replaceAll("-", "")
export function emptyBook(source: Book["source"], date = today(), id = newBookId()): Book {
  return {
    id,
    revision: 0,
    recordId: "",
    title: "",
    author: "",
    pendingWords: null,
    publisher: "",
    volume: "",
    year: "",
    cover: "",
    pages: null,
    isbn: "",
    words: null,
    wordSource: "",
    source,
    date,
  }
}

export const eligible = (order: LibraryOrder) =>
  order.type === "1" && ["1", "3", "9", "10"].includes(order.status) && !!order.books?.length

export function fromOrder(row: OrderedBook, date: string): Book {
  const volume = displayVolume(row.volume)
  return {
    ...emptyBook("order", date, ""),
    recordId: row.recordId,
    title: row.title,
    author: row.author || "",
    publisher: row.publisher || "",
    year: row.year || "",
    isbn: isbn13(row.isbn),
    cover: row.cover || "",
    volume: volume === "全册" ? "" : volume,
  }
}

export function draft(book: Book): Draft {
  return {
    ...book,
    bookIsbn: isbn13(book.isbn),
    amount: (book.words || book.pendingWords)?.toString() || "",
  }
}

// Resolve against the book behind the fields, not the previous keystroke.
// Scanning always starts fresh, even if the same barcode is scanned again.
export function resolveBook(value: Draft, scannedIsbn?: string): Draft {
  const isbn = scannedIsbn ?? value.isbn
  const normalized = isbn13(isbn)
  const changed = !!value.bookIsbn && !!normalized && value.bookIsbn !== normalized
  if (!scannedIsbn && !changed) return value
  const { id, revision, date, source } = value
  const book = emptyBook(changed && source === "order" ? "isbn" : source, date, id)
  const next = draft({ ...book, revision, isbn })
  if (!changed) {
    next.recordId = value.recordId
    next.orderRow = value.orderRow
  }
  return next
}

export function applyCatalogBook(value: Draft, result: CatalogBook, refresh: boolean): Draft {
  const next = {
    ...value,
    busy: undefined,
    candidates: undefined,
    bookIsbn: isbn13(result.isbn),
    matched: true,
  }
  for (const k of ["title", "author", "publisher", "volume", "year", "cover"] as const) {
    if (result[k]?.trim() && (refresh || !value[k].trim())) next[k] = result[k]
  }
  if (result.pages && (refresh || !value.pages)) next.pages = result.pages
  if (next.title !== value.title || next.volume !== value.volume) next.typedTitle = undefined
  if (refresh) next.distinct = false
  if (result.words && (refresh || !value.amount)) {
    next.amount = String(result.words)
    next.wordSource = "web"
  }
  return next
}

export function toWords(text: string) {
  const value = text.trim()
  const words = Number(value)
  return /^\d+$/.test(value) && words > 0 && words <= 999999999 ? words : null
}

export function suspicious(d: Draft) {
  const words = toWords(d.amount)
  const pages = d.pages ?? 0
  return (
    !!words &&
    (d.pendingWords === words ||
      words >= 1000000 ||
      (pages > 0 && words > pages * 1500) ||
      /套装|全\s*[0-9一二三四五六七八九十]+\s*册/.test(d.title) ||
      (!!d.volume.trim() && d.wordSource === "web"))
  )
}

export function payload(d: Draft): Book & { distinct?: boolean } {
  const {
    id,
    revision,
    date,
    source,
    title,
    author,
    publisher,
    year,
    volume,
    cover,
    recordId,
    distinct,
  } = d
  const words = toWords(d.amount)
  const pending = suspicious(d) && d.wordSource !== "verified"
  return {
    id,
    revision,
    date,
    source,
    title,
    author,
    publisher,
    year,
    volume,
    cover,
    recordId,
    distinct,
    pages: d.pages,
    isbn: isbn13(d.isbn),
    words: pending ? null : words,
    pendingWords: null,
    wordSource: words ? d.wordSource || "manual" : "",
  }
}

export function problem(d: Draft, others: Book[]) {
  if (!d.title.trim()) return "请填写书名"
  if (d.title.length > 500 || d.volume.length > 160) return "书名过长，请精简后保存"
  if (!d.date || d.date > today()) return "请选择读完日期，不能晚于今天"
  if (!d.isbn.trim()) return "请填写 ISBN"
  const isbn = isbn13(d.isbn)
  if (!isbn) return "请核对 ISBN 的长度和校验位"
  if (d.candidates) return "请选择对应的版本，或跳过查找"
  if (d.bookIsbn && isbn !== d.bookIsbn) return "ISBN 已更改，请核对书目信息"
  if (!d.amount.trim()) return "请填写字数"
  if (!toWords(d.amount)) return "字数请填写 1 到 999999999 之间的整数"
  if (!d.cover.trim()) return "请上传图书封面"
  if (suspicious(d) && d.wordSource !== "verified") return "请先核对并确认单册字数"
  const match = others.find((item) => sameBook(d, item))
  if (match) return `已于 ${match.date} 读完，请修改原记录`
  const related = others.filter((item) => item.id !== d.id && isbn13(item.isbn) === isbn)
  if (related.length && !d.volume.trim()) return "同一 ISBN 有多册，请在书名末尾注明上册、下册"
  if (related.some((item) => item.revision && !item.volume.trim()))
    return "请先修改同一 ISBN 的已读书名，注明上册、下册"
  if (!d.distinct && others.some((item) => similarBook(d, item)))
    return "请核对同名书籍是否为不同版本"
  return ""
}

export function totals(books: Pick<Book, "words">[]) {
  return {
    count: books.length,
    words: books.reduce((sum, book) => sum + (book.words || 0), 0),
    missing: books.filter((b) => !b.words).length,
  }
}
export type Totals = ReturnType<typeof totals>
export const exact = (words: number) => `${words.toLocaleString("zh-CN")} 字`
export function totalLabel(total: Totals, compact = false) {
  if (total.missing && total.missing === total.count) return "字数待补"
  return compact && total.words >= 10000
    ? `${Number((total.words / 10000).toFixed(2)).toLocaleString("zh-CN")} 万字`
    : exact(total.words)
}

export async function loadBooks(api: LibraryApi): Promise<Book[]> {
  type Batch = { items: Book[]; next: number | null; revision: number }
  for (let attempt = 0; ; attempt++) {
    try {
      let page = await api.post<Batch>("reading/list", {})
      const all = [...page.items]
      while (page.next !== null) {
        page = await api.post<Batch>("reading/list", { start: page.next, revision: page.revision })
        all.push(...page.items)
      }
      return all.sort(
        (a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title, "zh-CN"),
      )
    } catch (error) {
      if (!(error instanceof RequestError && error.code === "READING_CHANGED") || attempt >= 2)
        throw error
    }
  }
}
