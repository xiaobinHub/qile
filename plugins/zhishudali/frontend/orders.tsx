import { useCallback, useEffect, useId, useState } from "react"
import { dateLabel, eligible, fromOrder, sameBook } from "./reading/model"
import { useReading } from "./reading/shared"
import { ChevronDown, Truck } from "lucide-react"
import { Badge } from "@shared/components/ui/badge"
import { Skeleton } from "@shared/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@shared/components/ui/toggle-group"
import { usePages, useResource, type LibraryApi } from "./api"
import { Pager } from "./catalog"
import { bookPublication, displayVolume } from "./library-model"
import { ReceiptList, type Receipts } from "./receipts"
import type { LibraryOrder, Logistics, OrderQuery, OrderStatus, OrderType } from "./types"
import {
  Button,
  Cover,
  Loading,
  Overlay,
  PersonalEmptyState,
  Retry,
  useScrollPosition,
} from "./ui"

const initialOrder: OrderQuery = { type: "1", status: "all" }
const initialReturnOrder: OrderQuery = { type: "2", status: "all" }
const statusOptions = ["all", "3", "1", "9", "10"] as const
const previewBookCount = 2
const statuses: Record<OrderStatus, string> = {
  all: "全部",
  "3": "待付款",
  "1": "待发货",
  "9": "待收货",
  "10": "已完成",
}
function orderStatusLabel({ type, status }: LibraryOrder) {
  if (type === "2" && status === "8") return "待取件"
  return status === "2" ? "已取消" : statuses[status as OrderStatus] || `状态 ${status}`
}
const finishedStatus = (code: string) => code === "10" || code === "2"
const money = (amount: number) => (Number.isFinite(amount) ? `¥${amount.toFixed(2)}` : "")

function OrderCard({
  order,
  onTrack,
}: {
  order: LibraryOrder
  onTrack: (anchor: HTMLButtonElement) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const { library, open, books: read } = useReading()
  const booksId = useId()
  const books = order.books ?? []
  const visibleBooks = expanded ? books : books.slice(0, previewBookCount)
  const amount = order.amount == null ? "" : money(order.amount)

  return (
    <article className="zsd-box zsd-order">
      <header className="zsd-order-header">
        <div className="zsd-order-summary">
          <div className="zsd-order-title">
            <h3>{order.libraryName || "图书馆"}</h3>
            <Badge variant={finishedStatus(order.status) ? "outline" : "default"}>
              {orderStatusLabel(order)}
            </Badge>
          </div>
          <p className="zsd-order-meta">
            <span>下单时间 {order.createdAt || "未提供"}</span>
            <span>共 {books.length} 册</span>
            {amount && <span>订单金额 <strong>{amount}</strong></span>}
          </p>
          <p className="zsd-order-meta zsd-order-identifiers">
            <span>订单号 {order.number || "未提供"}</span>
            {order.waybill && <span>运单号 {order.waybill}</span>}
          </p>
        </div>
        <div className="zsd-wrap">
          {library && eligible(order) && (
            <Button
              variant="outline"
              onClick={(event) => open({ order, anchor: event.currentTarget, api: library })}
            >
              记为读完
            </Button>
          )}
          {order.waybill && order.logisticsReference && (
            <Button variant="outline" onClick={(event) => onTrack(event.currentTarget)}>
              <Truck data-icon="inline-start" />
              查看物流
            </Button>
          )}
        </div>
      </header>
      {books.length ? (
        <ul className="zsd-order-books" id={booksId}>
          {visibleBooks.map((book) => {
            const publication = bookPublication(book)
            const volume = displayVolume(book.volume)
            const entry = fromOrder(book, "")
            const finished = eligible(order) && read.find((item) => sameBook(item, entry))
            return (
              <li key={book.id}>
                <Cover className="zsd-cart-cover" url={book.cover} />
                <div className="zsd-cart-copy">
                  <h4>
                    {book.title || "书名未提供"}
                    {volume && volume !== "全册" && <span className="zsd-cart-volume"> · {volume}</span>}
                  </h4>
                  <span>{book.author || "作者未提供"}</span>
                  {publication && <span>{publication}</span>}
                  {finished && <span>已于 {dateLabel(finished.date)}读完</span>}
                </div>
              </li>
            )
          })}
        </ul>
      ) : (
        <PersonalEmptyState compact title="暂无图书清单" />
      )}
      {books.length > previewBookCount && (
        <Button
          className="zsd-order-expand"
          variant="link"
          aria-expanded={expanded}
          aria-controls={booksId}
          onClick={() => setExpanded((previous) => !previous)}
        >
          {expanded ? "收起书单" : `查看全部 ${books.length} 册`}
          <ChevronDown data-icon="inline-end" aria-hidden="true" />
        </Button>
      )}
    </article>
  )
}

function OrderListSkeleton() {
  return (
    <div className="zsd-order-loading" role="status" aria-label="正在读取订单">
      <span className="zsd-sr-only">正在读取订单…</span>
      {[0, 1].map((index) => (
        <div className="zsd-box zsd-order" key={index} aria-hidden="true">
          <div className="zsd-order-header">
            <div className="zsd-order-summary">
              <div className="zsd-order-title">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-5 w-12" />
              </div>
              <Skeleton className="h-3 w-52 max-w-full" />
              <Skeleton className="h-3 w-64 max-w-full" />
            </div>
            <Skeleton className="h-11 w-24" />
          </div>
          <ul className="zsd-order-books">
            {Array.from({ length: previewBookCount }, (_, bookIndex) => (
              <li key={bookIndex}>
                <Skeleton className="zsd-cart-skeleton-cover" />
                <div className="zsd-cart-copy">
                  <Skeleton className="zsd-skeleton-line" />
                  <Skeleton className="zsd-skeleton-line" />
                  <Skeleton className="zsd-skeleton-line" />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

function LogisticsDrawer({
  api,
  active,
  order,
  returnFocus,
  onClose,
}: {
  api: LibraryApi
  active: boolean
  order: LibraryOrder
  returnFocus: HTMLElement
  onClose: () => void
}) {
  const load = useCallback(
    () =>
      api.post<Logistics>("orders/logistics", {
        orderId: order.id,
        waybill: order.waybill,
        reference: order.logisticsReference,
      }),
    [api, order],
  )
  const result = useResource(load, active)
  return (
    <Overlay title="订单物流" side="right" returnFocus={returnFocus} onClose={onClose}>
      <div className="zsd-box zsd-stack">
        {result.data?.carrier && <strong>{result.data.carrier}</strong>}
        <span className="zsd-muted">运单号 {result.data?.waybill || order.waybill}</span>
      </div>
      {result.loading && !result.data && <Loading label="正在查询物流…" />}
      {result.error && <Retry message={result.error} onRetry={result.refresh} />}
      {result.data?.events.length ? (
        <ol className="zsd-timeline">
          {result.data.events.map((event, index) => (
            <li key={`${event.time}:${index}`}>
              <div className="zsd-spread">
                <strong>{event.title || event.status}</strong>
                <time className="zsd-muted">{event.time}</time>
              </div>
              {event.description && <p>{event.description}</p>}
            </li>
          ))}
        </ol>
      ) : result.data ? (
        <PersonalEmptyState compact title="暂无物流轨迹" />
      ) : null}
    </Overlay>
  )
}

export function OrdersPane({
  api,
  active,
  receipts,
  initialType = "1",
}: {
  api: LibraryApi
  active: boolean
  receipts: Receipts
  initialType?: OrderType
}) {
  const [track, setTrack] = useState<{ order: LibraryOrder; anchor: HTMLElement }>()
  const { setOrdersActive } = useReading()
  const initialQuery = initialType === "2" ? initialReturnOrder : initialOrder
  const pages = usePages<LibraryOrder, OrderQuery>(
    api,
    "orders/history",
    active,
    initialQuery,
    10,
    receipts.historyRevision,
  )
  const scroll = useScrollPosition(active)
  const { ref, onScroll } = scroll
  const orders = [...new Map(pages.items.map((order) => [order.id, order])).values()]
  const { type, status } = pages.query ?? initialQuery
  useEffect(() => {
    setOrdersActive(active && type === "1")
    return () => setOrdersActive(false)
  }, [active, type, setOrdersActive])
  const typeName = type === "1" ? "借阅单" : "还回单"
  const emptyTitle = status === "all" ? `暂无${typeName}` : `暂无${statuses[status]}的${typeName}`

  function filter(nextType: OrderType, nextStatus: OrderStatus) {
    scroll.reset()
    void pages.submit({ type: nextType, status: nextStatus })
  }

  return (
    <div className="zsd-pane">
      <div className="zsd-orders-toolbar">
        <div className="zsd-spread">
          <h2>我的订单</h2>
          {pages.pagination && (
            <p className="zsd-muted zsd-order-count" role="status">
              共 {pages.pagination.total} 笔订单
            </p>
          )}
        </div>
        <div className="zsd-wrap zsd-order-filters">
          <ToggleGroup
            className="zsd-order-types"
            type="single"
            variant="outline"
            spacing={0}
            aria-label="订单类型"
            value={type}
            onValueChange={(value) => {
              if (value === "1" || value === "2") filter(value, status)
            }}
          >
            <ToggleGroupItem value="1">借阅单</ToggleGroupItem>
            <ToggleGroupItem value="2">还回单</ToggleGroupItem>
          </ToggleGroup>
          <ToggleGroup
            className="zsd-order-statuses"
            type="single"
            spacing={1}
            aria-label="订单状态"
            value={status}
            onValueChange={(value) => {
              const nextStatus = statusOptions.find((option) => option === value)
              if (nextStatus) filter(type, nextStatus)
            }}
          >
            {statusOptions.map((code) => (
              <ToggleGroupItem key={code} value={code}>
                {statuses[code]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      </div>
      <div className="zsd-scroll zsd-personal-content" ref={ref} onScroll={onScroll}>
        <ReceiptList api={api} active={active} receipts={receipts} />
        {pages.loading && !orders.length && <OrderListSkeleton />}
        {pages.pagination && !orders.length && (
          <PersonalEmptyState title={emptyTitle} />
        )}
        {orders.map((order) => (
          <OrderCard key={order.id} order={order} onTrack={(anchor) => setTrack({ order, anchor })} />
        ))}
        <Pager {...pages} skeleton={!orders.length} />
      </div>
      {track && (
        <LogisticsDrawer
          api={api}
          active={active}
          order={track.order}
          returnFocus={track.anchor}
          onClose={() => setTrack(undefined)}
        />
      )}
    </div>
  )
}
