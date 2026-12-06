import type { Book, BookSummary, CartEntry, CartKey, Library } from "./types"

export function bookPublication(book: BookSummary) {
  return [book.publisher, book.year].filter(Boolean).join(" · ")
}

export function libraryName(libraries: Library[], code: string, fallback?: string) {
  return libraries.find((library) => library.code === code)?.name || fallback || code
}

export function groupBooks(books: Book[]) {
  const records = new Map<string, Map<string, Book>>()
  for (const book of books) {
    const editions = records.get(book.recordId) ?? new Map<string, Book>()
    editions.set(book.libCode, book)
    if (!records.has(book.recordId)) records.set(book.recordId, editions)
  }
  return Array.from(records.values(), (editions) => Array.from(editions.values()))
}

export const cartKey = ({ recordId, libraryCode, volume }: CartKey) =>
  JSON.stringify([recordId, libraryCode, volume])

export const cartItem = ({ book, volume }: CartEntry): CartKey => ({
  recordId: book.recordId,
  libraryCode: book.libCode,
  volume,
})

export function groupCart<T extends CartEntry>(entries: T[], libraries: Library[]) {
  const groups = new Map<string, { code: string; name: string; items: T[] }>()
  for (const entry of entries) {
    const code = entry.book.libCode
    let group = groups.get(code)
    if (!group) {
      group = { code, name: libraryName(libraries, code, entry.book.place), items: [] }
      groups.set(code, group)
    }
    group.items.push(entry)
  }
  return [...groups.values()]
}

export function cartUnavailable(entry: CartEntry) {
  if (entry.disabledReason) return entry.disabledReason
  if (entry.book.canLoanCount == null) return "库存待确认"
  if (entry.book.canLoanCount <= 0) return "当前不可借"
  return ""
}

export const stockLabel = (stock?: number | null) =>
  stock == null ? "库存未知" : stock > 0 ? `可借 ${stock} 册` : "暂无可借"

export const loanLabel = (stock?: number | null) =>
  stock == null ? "库存未知" : stock > 0 ? `可借 ${stock} 本` : "暂不可借"

export function displayVolume(volume?: string) {
  if (!volume) return ""
  if (/^[0-9]+:[0-9]+$/.test(volume)) {
    const [total, index] = volume.split(":")
    return Number(total) === 1 ? "全册" : `第${Number(index)}册`
  }
  const marker = volume.indexOf(":")
  return marker >= 0 ? volume.slice(marker + 1) || volume : volume
}
