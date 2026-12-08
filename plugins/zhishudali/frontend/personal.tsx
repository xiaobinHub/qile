import { useCallback, useState, type ReactNode } from "react"
import { BookOpen, ClipboardList, Heart, Loader2, MapPin, ShoppingCart, Ticket } from "lucide-react"
import { Badge } from "@shared/components/ui/badge"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@shared/components/ui/tabs"
import { AddressesPane } from "./address"
import { useResource, type LibraryApi } from "./api"
import { CartPane, LibraryMark } from "./cart"
import { CheckoutPage } from "./checkout"
import { BookCard, BookListSkeleton, type OpenBook } from "./catalog"
import { loanLabel } from "./library-model"
import { LoansPane, type ReturnDraft } from "./loans"
import { memberWriteError, OperationNotice, type MemberOperations } from "./member-operations"
import { OrdersPane } from "./orders"
import type { Receipts } from "./receipts"
import { ReturnPage } from "./returns"
import type { AvailableCoupon, BookSummary, CartKey, CouponLists, Items, Library, MyCoupon } from "./types"
import { Button, Loading, Notice, PersonalEmptyState, Retry, useScrollPosition } from "./ui"

const sections = [
  { id: "cart", label: "借书车", icon: ShoppingCart },
  { id: "loans", label: "当前借阅", icon: BookOpen },
  { id: "orders", label: "我的订单", icon: ClipboardList },
  { id: "favorites", label: "收藏", icon: Heart },
  { id: "coupons", label: "优惠券", icon: Ticket },
  { id: "addresses", label: "收货地址", icon: MapPin },
] as const
type Section = (typeof sections)[number]["id"]

function FavoritesPane({
  api,
  active,
  operations,
  openBook,
  notify,
}: {
  api: LibraryApi
  active: boolean
  operations: MemberOperations
  openBook: OpenBook
  notify: (message: string) => void
}) {
  const load = useCallback(
    () => api.get<Items<BookSummary>>("member/favorites"),
    [api, operations.revision],
  )
  const result = useResource(load, active)
  const [error, setError] = useState("")
  const [removingId, setRemovingId] = useState("")
  const favorites = [
    ...new Map(result.data?.items.map((book) => [book.recordId, book]) ?? []).values(),
  ]
  const canRemove = (recordId: string) =>
    active && !removingId && !result.loading && !result.error &&
    operations.canWrite("member/favorites/remove", { recordId })
  async function remove(book: BookSummary) {
    if (!canRemove(book.recordId)) return
    setRemovingId(book.recordId)
    setError("")
    try {
      await operations.write("member/favorites/remove", { recordId: book.recordId })
      if (api.isCurrent()) notify("已取消收藏。")
    } catch (cause) {
      if (api.isCurrent()) setError(memberWriteError(cause))
    } finally {
      if (api.isCurrent()) setRemovingId("")
    }
  }
  return (
    <div className="zsd-stack">
      <div className="zsd-spread">
        <h2>收藏</h2>
        {!!favorites.length && (
          <p className="zsd-muted" role="status">共 {favorites.length} 种图书</p>
        )}
      </div>
      {result.loading && !result.data && <BookListSkeleton rows label="正在读取收藏" />}
      {result.error && <Retry message={result.error} onRetry={result.refresh} />}
      {error && <Notice error>{error}</Notice>}
      {result.data && !favorites.length && (
        <PersonalEmptyState
          title="还没有收藏"
          description="可在图书详情中选择「加入收藏」。"
        />
      )}
      {!!favorites.length && (
        <div className="zsd-cart-group zsd-cart-list zsd-favorite-list">
          {favorites.map((book) => {
            const removing = removingId === book.recordId
            return (
              <BookCard
                key={book.recordId}
                book={book}
                layout="row"
                onOpen={(anchor) => openBook({ book }, anchor)}
                actions={
                  <>
                    <span className="zsd-cart-stock">{loanLabel(book.canLoanCount)}</span>
                    <Button
                      className="zsd-book-row-action"
                      variant="outline"
                      aria-label={`取消收藏《${book.title || "未命名图书"}》`}
                      aria-busy={removing || undefined}
                      disabled={!canRemove(book.recordId)}
                      onClick={() => void remove(book)}
                    >
                      取消收藏
                      {removing && (
                        <span className="zsd-book-row-action-mask">
                          <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />
                        </span>
                      )}
                    </Button>
                  </>
                }
              />
            )
          })}
        </div>
      )}
    </div>
  )
}

const couponStatuses: Record<Exclude<AvailableCoupon["status"], "eligible">, string> = {
  sold_out: "已领完",
  limit_reached: "已达领取上限",
  upcoming: "未开始",
  expired: "已过期",
  unknown: "状态未知",
}

function CouponTicket({ coupon, renderClaim }: {
  coupon: AvailableCoupon | MyCoupon
  renderClaim?: (coupon: AvailableCoupon) => ReactNode
}) {
  const owned = "remaining" in coupon
  const usableQuantity = owned && coupon.status === "usable" ? coupon.remaining : 0
  const { beginDate, endDate } = coupon
  return (
    <li className="zsd-coupon-ticket" data-status={coupon.status}>
      <div className="zsd-coupon-body">
        <h3>{coupon.title}</h3>
        {coupon.libraryName && (
          <div className="zsd-coupon-library">
            <span className="zsd-cart-library-icon">
              <LibraryMark />
            </span>
            <strong>{coupon.libraryName}</strong>
          </div>
        )}
        {(beginDate || endDate) && (
          <p className="zsd-muted zsd-coupon-validity">
            <span>有效期</span>{" "}
            <span>
              {beginDate && <time dateTime={beginDate}>{beginDate}</time>}
              {beginDate && endDate && " 至 "}
              {endDate && <time dateTime={endDate}>{endDate}</time>}
            </span>
          </p>
        )}
        {!owned && (
          <p className="zsd-muted">
            {coupon.limit == null ? "领取上限以官方规则为准" : `每人限领 ${coupon.limit} 张`} · 已领{" "}
            {coupon.claimed} 张
          </p>
        )}
      </div>
      <div className="zsd-coupon-stub">
        {owned ? (
          <p className="zsd-muted zsd-coupon-quantity">
            <strong>{usableQuantity.toLocaleString("zh-CN")}张</strong>
            <span>{usableQuantity > 0 ? "可用数量" : "可用"}</span>
          </p>
        ) : (
          <>
            {coupon.status === "eligible" ? (
              renderClaim?.(coupon) ?? (
                <p className="zsd-muted zsd-coupon-channel">
                  <span>仅在官方</span>
                  <wbr />
                  <span>小程序领取</span>
                </p>
              )
            ) : (
              <Badge className="zsd-coupon-status" variant="outline">
                {couponStatuses[coupon.status]}
              </Badge>
            )}
            <p className="zsd-muted zsd-coupon-stock">
              剩余{coupon.stock.toLocaleString("zh-CN")}张
            </p>
          </>
        )}
      </div>
    </li>
  )
}

function CouponList({ coupons, emptyTitle, renderClaim }: {
  coupons: (AvailableCoupon | MyCoupon)[]
  emptyTitle: string
  renderClaim?: (coupon: AvailableCoupon) => ReactNode
}) {
  if (!coupons.length) return <PersonalEmptyState title={emptyTitle} />
  return (
    <ul className="zsd-coupon-list" role="list">
      {coupons.map((coupon) => (
        <CouponTicket key={coupon.id} coupon={coupon} renderClaim={renderClaim} />
      ))}
    </ul>
  )
}

function CouponsPane({
  api,
  active,
  operations,
  receiptsRevision,
  notify,
}: {
  api: LibraryApi
  active: boolean
  operations: MemberOperations
  receiptsRevision: number
  notify: (message: string) => void
}) {
  const load = useCallback(
    () => api.get<CouponLists>("member/coupons"),
    [api, operations.revision, receiptsRevision],
  )
  const result = useResource(load, active)
  const data = result.data
  const [error, setError] = useState("")
  const [claimingId, setClaimingId] = useState("")
  const canClaim = (coupon: AvailableCoupon) =>
    active && data?.claimEnabled === true && coupon.status === "eligible" &&
    !claimingId && !result.loading && !result.error &&
    operations.canWrite("member/coupons/claim", { id: coupon.id })

  async function claim(coupon: AvailableCoupon) {
    if (!canClaim(coupon)) return
    setClaimingId(coupon.id)
    setError("")
    try {
      await operations.write("member/coupons/claim", { id: coupon.id })
      if (api.isCurrent()) notify("已领取优惠券。")
    } catch (cause) {
      if (api.isCurrent()) {
        const message = memberWriteError(cause)
        setError(message)
        if (message) result.refresh()
      }
    } finally {
      if (api.isCurrent()) setClaimingId("")
    }
  }

  function renderClaim(coupon: AvailableCoupon) {
    const claiming = claimingId === coupon.id
    return (
      <Button
        className="zsd-coupon-claim"
        size="sm"
        aria-label={`领取「${coupon.title}」`}
        aria-busy={claiming || undefined}
        disabled={!canClaim(coupon)}
        onClick={() => void claim(coupon)}
      >
        {claiming ? "领取中…" : "领取"}
      </Button>
    )
  }

  return (
    <div className="zsd-stack zsd-coupons">
      <h2>优惠券</h2>
      <Tabs defaultValue="available">
        <TabsList className="zsd-coupon-tabs" aria-label="优惠券分类">
          <TabsTrigger
            value="available"
            aria-label={data ? `可领取 ${data.counts.available} 种券` : undefined}
          >
            可领取
            {data && <span className="zsd-coupon-count">{data.counts.available}</span>}
          </TabsTrigger>
          <TabsTrigger value="mine" aria-label={data ? `我的券，可用 ${data.counts.mine} 张` : undefined}>
            我的券
            {data && <span className="zsd-coupon-count">{data.counts.mine}</span>}
          </TabsTrigger>
        </TabsList>
        {result.loading && !data && <Loading label="正在读取优惠券…" />}
        {result.error && <Retry message={result.error} onRetry={result.refresh} />}
        {error && <Notice error>{error}</Notice>}
        <TabsContent value="available">
          {data && (
            <CouponList
              coupons={data.available}
              emptyTitle="暂无可领取的优惠券"
              renderClaim={data.claimEnabled === true ? renderClaim : undefined}
            />
          )}
        </TabsContent>
        <TabsContent value="mine">
          {data && <CouponList coupons={data.mine} emptyTitle="暂无已领取的优惠券" />}
        </TabsContent>
      </Tabs>
    </div>
  )
}

function ScrollSection({
  name,
  selected,
  active,
  children,
}: {
  name: Section
  selected: Section
  active: boolean
  children: ReactNode
}) {
  const { ref, onScroll } = useScrollPosition(active && selected === name)
  return (
    <section
      className="zsd-scroll zsd-personal-content"
      ref={ref}
      onScroll={onScroll}
      hidden={selected !== name}
    >
      {children}
    </section>
  )
}

export function MyPane({
  api,
  active,
  libraries,
  operations,
  receipts,
  openBook,
  notify,
}: {
  api: LibraryApi
  active: boolean
  libraries: Library[]
  operations: MemberOperations
  receipts: Receipts
  openBook: OpenBook
  notify: (message: string) => void
}) {
  const [section, setSection] = useState<Section>("cart")
  const [checkout, setCheckout] = useState<{ items: CartKey[]; anchor: HTMLElement }>()
  const [returnBooking, setReturnBooking] = useState<ReturnDraft>()
  const [returnOrdersVisit, setReturnOrdersVisit] = useState(0)
  const confirming = !!checkout || !!returnBooking

  function showReturnOrders() {
    setReturnBooking(undefined)
    setReturnOrdersVisit((visit) => visit + 1)
    setSection("orders")
  }

  return (
    <div className="zsd-my-screen">
      <div className="zsd-my" data-return-confirmation={returnBooking ? "" : undefined}>
      <nav className="zsd-my-nav" aria-label="个人图书馆">
        {sections.map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            variant="sidebar-navigation"
            aria-current={id === section ? "page" : undefined}
            disabled={!!returnBooking && operations.busy}
            onClick={() => {
              setCheckout(undefined)
              setReturnBooking(undefined)
              setSection(id)
            }}
          >
            <Icon data-icon="inline-start" />
            {label}
          </Button>
        ))}
      </nav>
      <div className="zsd-pane zsd-my-body">
        {checkout && (
          <CheckoutPage
            api={api}
            active={active}
            items={checkout.items}
            libraries={libraries}
            operations={operations}
            receipts={receipts}
            returnFocus={checkout.anchor}
            onClose={() => setCheckout(undefined)}
            notify={notify}
          />
        )}
        {returnBooking && (
          <ReturnPage
            api={api}
            active={active}
            items={returnBooking.items}
            operations={operations}
            returnFocus={returnBooking.anchor}
            onClose={() => setReturnBooking(undefined)}
            onLoansChanged={returnBooking.clearSelection}
            onBooked={() => {
              returnBooking.clearSelection()
              showReturnOrders()
            }}
            onViewOrders={showReturnOrders}
            notify={notify}
          />
        )}
        <div className="zsd-personal-notice" hidden={confirming}>
          <OperationNotice operations={operations} onViewReturns={showReturnOrders} />
        </div>
        <section className="zsd-pane" hidden={confirming || section !== "cart"}>
          <CartPane
            api={api}
            active={active && section === "cart"}
            libraries={libraries}
            operations={operations}
            receipts={receipts}
            notify={notify}
            onCheckout={(items, anchor) => {
              setSection("cart")
              setCheckout({ items, anchor })
            }}
          />
        </section>
        <section className="zsd-pane" hidden={confirming || section !== "loans"}>
          <LoansPane
            api={api}
            active={active && section === "loans" && !returnBooking}
            operations={operations}
            notify={notify}
            onReturn={setReturnBooking}
          />
        </section>
        <section className="zsd-pane" hidden={confirming || section !== "orders"}>
          <OrdersPane
            key={returnOrdersVisit}
            api={api}
            active={active && section === "orders"}
            receipts={receipts}
            initialType={returnOrdersVisit ? "2" : "1"}
          />
        </section>
        <ScrollSection name="favorites" selected={section} active={active}>
          <FavoritesPane
            api={api}
            active={active && section === "favorites"}
            operations={operations}
            openBook={openBook}
            notify={notify}
          />
        </ScrollSection>
        <ScrollSection name="coupons" selected={section} active={active}>
          <CouponsPane
            api={api}
            active={active && section === "coupons"}
            operations={operations}
            receiptsRevision={receipts.revision}
            notify={notify}
          />
        </ScrollSection>
        <ScrollSection name="addresses" selected={section} active={active}>
          <AddressesPane
            api={api}
            active={active && section === "addresses"}
            operations={operations}
            notify={notify}
          />
        </ScrollSection>
      </div>
      </div>
    </div>
  )
}
