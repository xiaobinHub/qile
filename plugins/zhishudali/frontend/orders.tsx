import { useCallback, useState } from "react"
import { Package, Truck } from "lucide-react"
import { Badge } from "@shared/components/ui/badge"
import { ToggleGroup, ToggleGroupItem } from "@shared/components/ui/toggle-group"
import { usePages, useResource, type LibraryApi } from "./api"
import { Pager } from "./catalog"
import { displayVolume } from "./library-model"
import { ReceiptList, type Receipts } from "./receipts"
import type { LibraryOrder, Logistics, OrderQuery, OrderStatus, OrderType } from "./types"
import {
  Button,
  Cover,
  EmptyState,
  Loading,
  Overlay,
  Retry,
  useScrollPosition,
} from "./ui"

const initialOrder: OrderQuery = { type: "1", status: "all" }
const statuses: Record<OrderStatus, string> = {
  all: "全部",
  "3": "待付款",
  "1": "待发货",
  "9": "待收货",
  "10": "已完成",
}
const orderStatusLabel = (code: string) =>
  code === "2" ? "已取消" : statuses[code as OrderStatus] || `状态 ${code}`
const finishedStatus = (code: string) => code === "10" || code === "2"
const money = (amount: number) => (Number.isFinite(amount) ? `¥${amount.toFixed(2)}` : "")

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
        <EmptyState title="暂无物流轨迹" icon={Truck} />
      ) : null}
    </Overlay>
  )
}

export function OrdersPane({
  api,
  active,
  receipts,
}: {
  api: LibraryApi
  active: boolean
  receipts: Receipts
}) {
  const [type, setType] = useState<OrderType>("1")
  const [status, setStatus] = useState<OrderStatus>("all")
  const [track, setTrack] = useState<{ order: LibraryOrder; anchor: HTMLElement }>()
  const pages = usePages<LibraryOrder, OrderQuery>(
    api,
    "orders/history",
    active,
    initialOrder,
    10,
    receipts.historyRevision,
  )
  const scroll = useScrollPosition(active)
  const { ref, onScroll } = scroll
  const orders = [...new Map(pages.items.map((order) => [order.id, order])).values()]

  function filter(nextType: OrderType, nextStatus: OrderStatus) {
    scroll.reset()
    setType(nextType)
    setStatus(nextStatus)
    void pages.submit({ type: nextType, status: nextStatus })
  }

  return (
    <div className="zsd-pane">
      <div className="zsd-page-heading">
        <div className="zsd-section-copy">
          <h2>我的订单</h2>
          <p className="zsd-muted">查看借阅单、还回单和物流进度。</p>
        </div>
      </div>
      <div className="zsd-orders-toolbar">
        <ToggleGroup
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
          type="single"
          variant="outline"
          aria-label="订单状态"
          value={status}
          onValueChange={(value) => {
            if (value === "all" || value === "3" || value === "1" || value === "9" || value === "10")
              filter(type, value)
          }}
        >
          {(["all", "3", "1", "9", "10"] as const).map((code) => (
            <ToggleGroupItem key={code} value={code}>
              {statuses[code]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="zsd-scroll zsd-personal-content" ref={ref} onScroll={onScroll}>
        <ReceiptList api={api} active={active} receipts={receipts} />
        {pages.pagination && (
          <p className="zsd-muted" role="status">
            共 {pages.pagination.total} 笔订单
          </p>
        )}
        {pages.pagination && !orders.length && (
          <EmptyState
            title={type === "1" ? "暂无匹配的借阅单" : "暂无匹配的还回单"}
            icon={Package}
          />
        )}
        {orders.map((order) => {
          const volume = (value: string) => displayVolume(value)
          const amount = order.amount == null ? "" : money(order.amount)
          return (
            <article key={order.id} className="zsd-box zsd-order">
              <header className="zsd-spread">
                <h3>{order.libraryName || "图书馆"}</h3>
                <Badge variant={finishedStatus(order.status) ? "outline" : "default"}>
                  {orderStatusLabel(order.status)}
                </Badge>
              </header>
              <p className="zsd-order-meta">
                <span>订单号：{order.number || "未提供"}</span>
                <span>下单时间：{order.createdAt || "未提供"}</span>
              </p>
              {order.books?.length ? (
                <ul className="zsd-order-books">
                  {order.books.map((book) => {
                    const edition = [book.publisher, book.year].filter(Boolean).join(" · ")
                    const copy = volume(book.volume)
                    return (
                      <li key={book.id}>
                        <Cover className="zsd-member-cover" url={book.cover} />
                        <div className="zsd-member-copy">
                          <strong>
                            {book.title || "书名未提供"}
                            {copy && <span className="zsd-member-volume"> · {copy}</span>}
                          </strong>
                          <span>{book.author || "作者未提供"}</span>
                          {edition && <span>{edition}</span>}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className="zsd-muted">暂无图书清单</p>
              )}
              <footer className="zsd-order-foot">
                <div className="zsd-order-totals">
                  <span>共 {order.books?.length ?? 0} 册</span>
                  {amount && (
                    <span>
                      订单金额：<strong>{amount}</strong>
                    </span>
                  )}
                </div>
                {order.waybill && (
                  <div className="zsd-order-shipping">
                    <span>运单号：{order.waybill}</span>
                    {order.logisticsReference && (
                      <Button
                        variant="outline"
                        onClick={(event) => setTrack({ order, anchor: event.currentTarget })}
                      >
                        <Truck data-icon="inline-start" />
                        查看物流
                      </Button>
                    )}
                  </div>
                )}
              </footer>
            </article>
          )
        })}
        <Pager {...pages} />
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
