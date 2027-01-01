import { useContext, useEffect, useId, useMemo, useState } from "react"
import { usePages } from "../api"
import type { LibraryOrder, OrderQuery } from "../types"
import { Button, Loading, SurfaceContext } from "../ui"
import { type Book, fromOrder, eligible, sameBook } from "./model"
import { BookLabel, Cover, useReading } from "./shared"

const finished: OrderQuery = { type: "1", status: "10" }
export function OrderPicker({
  initial,
  selected,
  onSelect,
  notify,
  visible,
}: {
  initial?: LibraryOrder
  selected?: string
  onSelect: (row: string, book: Book) => void
  notify: (message: string) => void
  visible: boolean
}) {
  const { active } = useContext(SurfaceContext)!
  const { library, books } = useReading()
  const group = useId()
  const [extra, setExtra] = useState(!initial)
  const pages = usePages<LibraryOrder, OrderQuery>(
    library!,
    "orders/history",
    active && visible && extra,
    finished,
    10,
  )
  const orders = useMemo(() => {
    const source = initial ? [initial, ...pages.items] : pages.items
    const unique = new Map(source.filter(eligible).map((order) => [order.id, order]))
    return [...unique.values()]
      .map((order) => ({
        ...order,
        books: order.books
          .map((row) => ({ id: order.id + ":" + row.id, book: fromOrder(row, "") }))
          .filter(({ book }) => !books.some((saved) => sameBook(saved, book))),
      }))
      .filter((order) => order.books.length)
  }, [initial, pages.items, books])

  // A whole history page can disappear when all its books have already been added.
  const { pagination, next, loading, error } = pages
  useEffect(() => {
    if (active && visible && !orders.length && pagination?.hasNextPage && !loading && !error) next()
  }, [active, visible, orders.length, pagination, next, loading, error])
  useEffect(() => {
    if (error && active && visible) notify(error)
  }, [active, visible, notify, error])

  return (
    <div className="zsd-stack" role="radiogroup" aria-label="选择一本读完的书" hidden={!visible}>
      {orders.map((order) => (
        <section key={order.id} className="zsd-box zsd-stack">
          <div className="zsd-spread">
            <strong>
              {order.createdAt.slice(0, 10)} · {order.libraryName}
            </strong>
            <small className="zsd-muted">
              {order.status === "10" ? "已完成" : "借阅单"} {order.number}
            </small>
          </div>
          {order.books.map(({ id, book }) => (
            <label key={id} className="zrd-row">
              <input
                type="radio"
                name={group}
                value={id}
                checked={selected === id}
                onChange={() => onSelect(id, book)}
              />
              <Cover book={book} />
              <BookLabel book={book} />
            </label>
          ))}
        </section>
      ))}
      {!extra && !orders.length && <p className="zsd-muted">这张借阅单里的书都已添加</p>}
      {!extra && (
        <Button variant="outline" onClick={() => setExtra(true)}>
          查看其他借阅单
        </Button>
      )}
      {loading && <Loading label="正在读取借阅单…" />}
      {error && (
        <Button variant="outline" onClick={pages.retry}>
          重新加载借阅单
        </Button>
      )}
      {pagination && !pagination.hasNextPage && !orders.length && (
        <p className="zsd-muted">暂无可添加的图书</p>
      )}
      {pagination?.hasNextPage && orders.length > 0 && !loading && !error && (
        <Button variant="outline" onClick={next}>
          加载更多借阅单
        </Button>
      )}
    </div>
  )
}
