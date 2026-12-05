import { useCallback, useState, type ReactNode } from "react"
import { ClipboardList, Heart, MapPin, ShoppingCart, Ticket } from "lucide-react"
import { Badge } from "@shared/components/ui/badge"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@shared/components/ui/tabs"
import { AddressesPane } from "./address"
import { useResource, type LibraryApi } from "./api"
import { CartPane } from "./cart"
import { CheckoutPage } from "./checkout"
import { type OpenBook } from "./catalog"
import { loanLabel } from "./library-model"
import { memberWriteError, OperationNotice, type MemberOperations } from "./member-operations"
import { OrdersPane } from "./orders"
import type { Receipts } from "./receipts"
import type { AvailableCoupon, BookSummary, CartKey, CouponLists, Items, Library, MyCoupon } from "./types"
import { Button, Cover, EmptyState, Loading, Notice, Retry, useScrollPosition } from "./ui"

const sections = [
  { id: "cart", label: "借书车", icon: ShoppingCart },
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
  const favorites = [
    ...new Map(result.data?.items.map((book) => [book.recordId, book]) ?? []).values(),
  ]
  async function remove(book: BookSummary) {
    setError("")
    try {
      await operations.write("member/favorites/remove", { recordId: book.recordId })
      notify("已取消收藏。")
    } catch (cause) {
      if (api.isCurrent()) setError(memberWriteError(cause))
    }
  }
  return (
    <div className="zsd-stack">
      <div className="zsd-section-copy">
        <h2>收藏</h2>
        <p className="zsd-muted">查看已收藏的图书，方便以后借阅。</p>
      </div>
      {result.loading && !result.data && <Loading label="正在读取收藏…" />}
      {result.error && <Retry message={result.error} onRetry={result.refresh} />}
      {error && <Notice error>{error}</Notice>}
      {result.data && !favorites.length && (
        <EmptyState
          title="还没有收藏"
          description="收藏喜欢的图书，方便日后加入借书车。"
          icon={Heart}
        />
      )}
      {!!favorites.length && (
        <div className="zsd-member-list">
          {favorites.map((book) => (
            <article className="zsd-box zsd-member-row zsd-favorite-row" key={book.recordId}>
              <Button
                variant="ghost"
                className="zsd-member-open"
                aria-label={`查看《${book.title || "未命名图书"}》馆藏`}
                onClick={(event) => openBook({ book }, event.currentTarget)}
              >
                <Cover className="zsd-member-cover" url={book.cover} />
                <span className="zsd-member-copy">
                  <strong>{book.title || "书名未提供"}</strong>
                  <span>作者：{book.author || "佚名"}</span>
                  <span>{[book.publisher || "不详", book.year || "年份不详"].join(" · ")}</span>
                </span>
              </Button>
              <div className="zsd-member-side">
                <Badge variant={book.canLoanCount ? "default" : "outline"}>
                  {loanLabel(book.canLoanCount)}
                </Badge>
                <Button
                  variant="outline"
                  aria-label={`取消收藏《${book.title}》`}
                  disabled={
                    !active ||
                    !operations.canWrite() ||
                    result.loading ||
                    !!result.error
                  }
                  onClick={() => void remove(book)}
                >
                  取消收藏
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  )
}

const couponStatuses: Record<AvailableCoupon["status"] | MyCoupon["status"], string> = {
  eligible: "官方可领",
  usable: "可使用",
  used_up: "已用完",
  sold_out: "已领完",
  limit_reached: "已达领取上限",
  upcoming: "未开始",
  expired: "已过期",
  unknown: "状态未知",
}

function CouponCard({ coupon }: { coupon: AvailableCoupon | MyCoupon }) {
  const status = couponStatuses[coupon.status]
  const active = coupon.status === "usable" || coupon.status === "eligible"
  const owned = "remaining" in coupon
  return (
    <article className={active ? "zsd-box zsd-coupon" : "zsd-box zsd-coupon is-inactive"}>
      <div className="zsd-coupon-main">
        <h3>{coupon.title}</h3>
        {coupon.libraryName && <p>{coupon.libraryName}</p>}
        <p>
          {owned
            ? `可用 ${coupon.status === "usable" ? coupon.remaining : 0} 张`
            : [
                coupon.limit == null ? "领取上限以官方规则为准" : `每人限领 ${coupon.limit} 张`,
                `已领 ${coupon.claimed} 张`,
              ].join(" · ")}
        </p>
        {!owned && <p>本期剩余：{coupon.stock.toLocaleString("zh-CN")} 张</p>}
        {(coupon.beginDate || coupon.endDate) && (
          <p>
            有效期：{coupon.beginDate} 至 {coupon.endDate}
          </p>
        )}
      </div>
      <div className="zsd-coupon-action">
        {coupon.status === "eligible" ? (
          <>
            <Button disabled>领取</Button>
            <p>请在官方小程序领取</p>
          </>
        ) : coupon.status === "sold_out" ? (
          <span className="zsd-coupon-stamp">已领完</span>
        ) : (
          status && <Badge variant={coupon.status === "usable" ? "default" : "outline"}>{status}</Badge>
        )}
      </div>
    </article>
  )
}

function CouponsPane({
  api,
  active,
  revision,
}: {
  api: LibraryApi
  active: boolean
  revision: number
}) {
  const load = useCallback(() => api.get<CouponLists>("member/coupons"), [api, revision])
  const result = useResource(load, active)
  return (
    <div className="zsd-stack zsd-coupons">
      <div className="zsd-section-copy">
        <h2>优惠券</h2>
        <p className="zsd-muted">领取借阅优惠，查看已领取的券。</p>
      </div>
      {result.loading && !result.data && <Loading label="正在读取优惠券…" />}
      {result.error && <Retry message={result.error} onRetry={result.refresh} />}
      <Tabs defaultValue="available">
        <TabsList className="zsd-pill-tabs" aria-label="优惠券分类">
          <TabsTrigger value="available">
            可领取{" "}
            {result.data && (
              <Badge aria-hidden="true" variant="outline">
                {result.data.counts.available}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="mine">
            我的券{" "}
            {result.data && (
              <Badge aria-hidden="true" variant="outline">
                {result.data.counts.mine}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="available" className="zsd-stack">
          <p className="zsd-muted">本期优惠券</p>
          {result.data && !result.data.available.length && (
            <EmptyState title="暂无可领取的优惠券" icon={Ticket} />
          )}
          {result.data?.available.map((coupon) => (
            <CouponCard key={coupon.id} coupon={coupon} />
          ))}
        </TabsContent>
        <TabsContent value="mine" className="zsd-stack">
          <p className="zsd-muted">你已领取的优惠券</p>
          {result.data && !result.data.mine.length && (
            <EmptyState title="暂无已领取的优惠券" icon={Ticket} />
          )}
          {result.data?.mine.map((coupon) => (
            <CouponCard key={coupon.id} coupon={coupon} />
          ))}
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
  return (
    <div className="zsd-my-screen">
      <div className="zsd-my">
      <nav className="zsd-my-nav" aria-label="个人图书馆">
        {sections.map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            variant="sidebar-navigation"
            aria-current={id === section ? "page" : undefined}
            onClick={() => {
              setCheckout(undefined)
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
        <div className="zsd-personal-notice" hidden={!!checkout}>
          <OperationNotice operations={operations} />
        </div>
        <section className="zsd-pane" hidden={!!checkout || section !== "cart"}>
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
        <section className="zsd-pane" hidden={!!checkout || section !== "orders"}>
          <OrdersPane api={api} active={active && section === "orders"} receipts={receipts} />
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
            revision={receipts.revision}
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
