import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ArrowLeft, Plus } from "lucide-react"
import { Badge } from "@shared/components/ui/badge"
import { Skeleton } from "@shared/components/ui/skeleton"
import { AddressEditor } from "./address"
import { CartBookCopy, LibraryMark } from "./cart"
import { errorText, useResource, type LibraryApi } from "./api"
import { cartItem, cartKey, cartUnavailable, groupCart } from "./library-model"
import { OperationNotice, type MemberOperations } from "./member-operations"
import { existingReceiptId, isCheckoutRejection, ReceiptCard, type Receipts } from "./receipts"
import type { Address, CartEntry, CartKey, CheckoutContext, Library, PrepareResult, Quote } from "./types"
import { Button, Cover, Loading, NativeSelect, Notice, Overlay, PersonalEmptyState, Retry } from "./ui"

function addressText(address: Address) {
  return [address.province, address.city, address.area, address.town, address.detail]
    .filter(Boolean)
    .join("")
}

function AddressChoice({ address, action }: { address: Address; action?: ReactNode }) {
  return (
    <span className="zsd-address-summary">
      <span className="zsd-address-title">
        <strong>
          {address.name} · {address.phone}
        </strong>
        {address.isDefault && <Badge variant="default">默认地址</Badge>}
        {action}
      </span>
      <span>{addressText(address)}</span>
    </span>
  )
}

function CheckoutBook({ item }: { item: CartEntry }) {
  const reason = cartUnavailable(item)
  return (
    <article className={reason ? "zsd-checkout-book is-unavailable" : "zsd-checkout-book"}>
      <Cover className="zsd-cart-cover" url={item.book.cover} />
      <CartBookCopy entry={item}>
        {reason && <p className="zsd-checkout-warning">{reason}，请返回借书车调整。</p>}
      </CartBookCopy>
    </article>
  )
}

function CheckoutSkeleton({ count }: { count: number }) {
  return (
    <div className="zsd-checkout-layout" role="status" aria-label="正在读取借书确认信息">
      <span className="zsd-sr-only">正在读取借书确认信息…</span>
      <div className="zsd-checkout-main" aria-hidden="true">
        <div className="zsd-box zsd-checkout-card">
          <div className="zsd-address-title">
            <Skeleton className="h-4 w-40 max-w-full" />
            <Skeleton className="ms-auto h-8 w-20" />
          </div>
          <Skeleton className="h-4 w-64 max-w-full" />
        </div>
        <div className="zsd-cart-group">
          <div className="zsd-cart-group-head">
            <Skeleton className="zsd-cart-library-icon" />
            <Skeleton className="zsd-cart-skeleton-title" />
            <Skeleton className="zsd-cart-count h-3 w-8" />
          </div>
          <div className="zsd-checkout-books">
            {Array.from({ length: Math.min(count, 5) }, (_, index) => (
              <div className="zsd-checkout-book" key={index}>
                <Skeleton className="zsd-cart-skeleton-cover" />
                <div className="zsd-cart-copy">
                  <Skeleton className="zsd-skeleton-line" />
                  <Skeleton className="zsd-skeleton-line" />
                  <Skeleton className="zsd-skeleton-line" />
                </div>
              </div>
            ))}
          </div>
          <div className="zsd-checkout-fees">
            <div className="zsd-checkout-pair">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-24" />
            </div>
          </div>
        </div>
      </div>
      <div className="zsd-box zsd-checkout-summary" aria-hidden="true">
        <Skeleton className="h-4 w-16" />
        <Skeleton className="zsd-skeleton-line" />
        <Skeleton className="zsd-skeleton-line" />
        <Skeleton className="zsd-skeleton-line" />
      </div>
    </div>
  )
}

export function CheckoutPage({
  api,
  active,
  items,
  libraries,
  operations,
  receipts,
  returnFocus,
  onClose,
  notify,
}: {
  api: LibraryApi
  active: boolean
  items: CartKey[]
  libraries: Library[]
  operations: MemberOperations
  receipts: Receipts
  returnFocus: HTMLElement
  onClose: () => void
  notify: (message: string) => void
}) {
  const [addressId, setAddressId] = useState<string | null>()
  const [coupons, setCoupons] = useState<Record<string, string>>({})
  const [quote, setQuote] = useState<Quote>()
  const [expired, setExpired] = useState(false)
  const [selectedReceiptId, setReceiptId] = useState("")
  const [error, setError] = useState("")
  const [preparing, setPreparing] = useState(false)
  const [addingAddress, setAddingAddress] = useState<HTMLElement>()
  const [pickingAddress, setPickingAddress] = useState<HTMLElement>()
  const [pendingAddressId, setPendingAddressId] = useState("")
  const preparingRef = useRef(false)
  const confirmingRef = useRef(false)
  const id = useId()
  const receiptId = receipts.receiptIdsByQuote[selectedReceiptId] ?? selectedReceiptId
  const receipt = receipts.local[receiptId]
  const loadContext = useCallback(
    () => api.get<CheckoutContext>("checkout/context"),
    [api, operations.revision],
  )
  const data = useResource(loadContext, active && !quote && !receiptId)
  const keys = new Set(items.map(cartKey))
  const addresses = data.data?.addresses ?? []
  const address = addressId === undefined
    ? addresses.find((item) => item.isDefault) ?? addresses[0]
    : addresses.find((item) => item.id === addressId)
  const current = data.data?.cart.filter((entry) => keys.has(cartKey(cartItem(entry)))) ?? []
  const eligible =
    current.length > 0 && current.length === items.length && !current.some(cartUnavailable)
  const groups = groupCart(current, libraries).map((group) => {
    const choices = data.data?.coupons.filter((coupon) => coupon.libraryCode === group.code) ?? []
    const couponId = choices.find((item) => item.id === coupons[group.code])?.id || choices[0]?.id
    return {
      ...group,
      choices,
      couponId,
      items: [...group.items].sort(
        (left, right) => Number(!!cartUnavailable(left)) - Number(!!cartUnavailable(right)),
      ),
    }
  })
  const covered = !!groups.length && groups.every((group) => !!group.couponId)
  const noMissingInfo = !!address && eligible && covered
  const busy = preparing || (!!receiptId && receipts.busy.has(receiptId))
  const canCheckout = operations.canCheckout(items, quote?.address.id ?? address?.id)
  const ready =
    active && canCheckout && !busy && !data.loading && !data.error && noMissingInfo
  const canSaveAddress = operations.canWrite("member/addresses/save", {})

  const headingRef = useRef<HTMLHeadingElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const title = receiptId ? "借阅提交回执" : quote ? "确认提交借阅订单" : "确认借书"
  const step = receiptId ? "receipt" : quote ? "quote" : "review"

  useEffect(() => {
    if (!quote) return
    const remaining = Date.parse(quote.expiresAt) - Date.now()
    if (!Number.isFinite(remaining)) return
    const timeout = window.setTimeout(() => setExpired(true), Math.max(0, remaining))
    return () => window.clearTimeout(timeout)
  }, [quote])

  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    headingRef.current?.focus({ preventScroll: true })
  }, [step])

  useEffect(() => {
    return () => {
      const focused = document.activeElement
      const keepFocus =
        focused instanceof HTMLElement && focused.isConnected && focused !== document.body
      if (!keepFocus && returnFocus.isConnected) returnFocus.focus({ preventScroll: true })
    }
  }, [returnFocus])

  async function prepare() {
    if (!ready || !address || preparingRef.current) return
    preparingRef.current = true
    setPreparing(true)
    setError("")
    try {
      const result = await api.post<PrepareResult>("checkout/prepare", {
        items,
        addressId: address.id,
        coupons: groups.map((group) => ({ libraryCode: group.code, couponId: group.couponId })),
      })
      if (!api.isCurrent()) return
      if ("receipt" in result) {
        receipts.record(result.receipt)
        setReceiptId(result.receipt.id)
      } else {
        setExpired(false)
        setQuote(result.quote)
      }
    } catch (cause) {
      if (!api.isCurrent()) return
      const linkedId = existingReceiptId(cause)
      if (linkedId) {
        setReceiptId(linkedId)
        await receipts.lookup(linkedId)
        return
      }
      setError(errorText(cause))
      if (isCheckoutRejection(cause, "MEMBER_TARGET_PENDING"))
        void operations.findConflicts({ cart: items, addresses: [{ id: address.id }] })
      data.refresh()
    } finally {
      preparingRef.current = false
      if (api.isCurrent()) setPreparing(false)
    }
  }

  async function confirm() {
    if (!quote || expired || busy || !active || !canCheckout || confirmingRef.current) return
    if (Date.parse(quote.expiresAt) <= Date.now()) {
      setExpired(true)
      return
    }
    confirmingRef.current = true
    try {
      setReceiptId(quote.id)
      setQuote(undefined)
      const actualId = await receipts.submit(quote, () => {
        void operations.findConflicts({ cart: items, addresses: [{ id: quote.address.id }] })
      })
      if (actualId && api.isCurrent()) setReceiptId(actualId)
    } finally {
      confirmingRef.current = false
    }
  }

  const addressPicker = (
    <Button
      variant="outline"
      disabled={!active || busy}
      onClick={(event) => {
        setPendingAddressId(address?.id ?? "")
        setPickingAddress(event.currentTarget)
      }}
    >
      {address ? "更改地址" : "选择收货地址"}
    </Button>
  )

  return (
    <>
      <section className="zsd-checkout-page" aria-busy={busy}>
        <header className="zsd-checkout-heading">
          <div className="zsd-checkout-heading-row">
            {!quote && (
              <Button
                variant="outline"
                size="icon"
                className="zsd-checkout-back"
                aria-label="返回借书车"
                title="返回借书车"
                disabled={busy}
                onClick={onClose}
              >
                <ArrowLeft aria-hidden="true" />
              </Button>
            )}
            <h2 tabIndex={-1} ref={headingRef}>
              {title}
            </h2>
          </div>
        </header>
        <div className="zsd-scroll zsd-checkout-body" ref={bodyRef}>
        <OperationNotice operations={operations} />
        {receipt ? (
          <ReceiptCard receipt={receipt} receipts={receipts} />
        ) : receiptId ? (
          busy ? (
            <Loading label="正在读取借阅回执…" />
          ) : (
            <Retry
              message={receipts.errors[receiptId] || "借阅回执暂时无法读取。"}
              onRetry={() => void receipts.lookup(receiptId)}
            />
          )
        ) : quote ? (
          <div className="zsd-checkout-confirm">
            {expired && <Notice error>本次确认已过期，请返回重新核对。</Notice>}
            <AddressChoice address={quote.address} />
            {quote.groups.map((group) => (
              <section key={group.libraryCode}>
                <div className="zsd-checkout-pair">
                  <span>
                    {group.libraryName} · {group.items.length} 册
                  </span>
                  <strong>{group.coupon.title}</strong>
                </div>
                {group.items.map((item) => (
                  <p className="zsd-muted" key={cartKey(cartItem(item))}>
                    {item.book.title} · {item.volumeLabel || item.volume}
                  </p>
                ))}
              </section>
            ))}
            <div className="zsd-checkout-pair zsd-checkout-total">
              <span>共 {quote.count} 册，应付金额</span>
              <strong>¥0.00</strong>
            </div>
            <p className="zsd-muted">
              确认后将向佛山图书馆提交借阅订单，成功后移出本次选中的借书车记录。
            </p>
          </div>
        ) : (
          <>
            {data.loading && !data.data && <CheckoutSkeleton count={items.length} />}
            {data.error && <Retry message={data.error} onRetry={data.refresh} />}
            {error && <Notice error>{error}</Notice>}
            {data.data && (
              <>
                {!eligible && <Notice error>所选图书的库存或借书车已变化，请返回调整册次。</Notice>}
                <div className="zsd-checkout-layout">
                  <div className="zsd-checkout-main">
                    <section className="zsd-box zsd-checkout-card" aria-label="收货地址">
                      {address ? (
                        <AddressChoice address={address} action={addressPicker} />
                      ) : addresses.length ? (
                        addressPicker
                      ) : (
                        <PersonalEmptyState compact title="请先新增收货地址。">
                          <Button
                            id={id + "-new-address"}
                            variant="outline"
                            disabled={!active || busy || !canSaveAddress}
                            onClick={(event) => setAddingAddress(event.currentTarget)}
                          >
                            <Plus data-icon="inline-start" />
                            新增地址
                          </Button>
                        </PersonalEmptyState>
                      )}
                    </section>
                    {groups.map((group) => (
                      <section key={group.code} className="zsd-cart-group">
                        <div className="zsd-cart-group-head">
                          <span className="zsd-cart-library-icon">
                            <LibraryMark />
                          </span>
                          <h3>{group.name}</h3>
                          <span className="zsd-cart-count">{group.items.length} 册</span>
                        </div>
                        <div className="zsd-checkout-books">
                          {group.items.map((item) => (
                            <CheckoutBook item={item} key={cartKey(cartItem(item))} />
                          ))}
                        </div>
                        <div className="zsd-checkout-fees">
                          {group.choices.length ? (
                            <div className="zsd-checkout-coupon">
                              <label htmlFor={id + group.code}>免邮券</label>
                              <NativeSelect
                                id={id + group.code}
                                value={group.couponId}
                                disabled={busy}
                                onChange={(event) =>
                                  setCoupons((previous) => ({
                                    ...previous,
                                    [group.code]: event.target.value,
                                  }))
                                }
                              >
                                {group.choices.map((coupon) => (
                                  <option value={coupon.id} key={coupon.id}>
                                    {coupon.title} · 剩余{coupon.remaining}张
                                  </option>
                                ))}
                              </NativeSelect>
                            </div>
                          ) : null}
                          <div className="zsd-checkout-pair">
                            <span>本组应付</span>
                            <strong>{group.choices.length ? "¥0.00（免邮）" : "需有效免邮券"}</strong>
                          </div>
                        </div>
                      </section>
                    ))}
                  </div>
                  <aside className="zsd-box zsd-checkout-summary">
                    <h3>订单合计</h3>
                    <div className="zsd-checkout-pair">
                      <span>已选图书</span>
                      <strong>{current.length} 册</strong>
                    </div>
                    {groups.map((group) => (
                      <div className="zsd-checkout-pair" key={group.code}>
                        <span>{group.name}</span>
                        <span>{group.items.length} 册</span>
                      </div>
                    ))}
                    <div className="zsd-checkout-pair zsd-checkout-total">
                      <span>应付金额</span>
                      <strong>{covered ? "¥0.00" : "需有效免邮券"}</strong>
                    </div>
                  </aside>
                </div>
              </>
            )}
          </>
        )}
        </div>
        {!receiptId && (
          <footer className="zsd-checkout-actions">
            {quote ? (
              <>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setQuote(undefined)
                    data.refresh()
                  }}
                >
                  返回修改
                </Button>
                <Button
                  disabled={!active || expired || busy || !canCheckout}
                  onClick={() => void confirm()}
                >
                  确认提交
                </Button>
              </>
            ) : (
              <Button disabled={!ready} onClick={() => void prepare()}>
                {preparing ? "正在核对…" : "核对订单"}
              </Button>
            )}
          </footer>
        )}
      </section>
      {pickingAddress && (
        <Overlay
          title="更换收货地址"
          returnFocus={pickingAddress}
          onClose={() => setPickingAddress(undefined)}
          actions={
            <>
              <Button
                variant="outline"
                disabled={!active || !canSaveAddress}
                onClick={(event) => setAddingAddress(event.currentTarget)}
              >
                <Plus data-icon="inline-start" />
                新增地址
              </Button>
              <Button
                disabled={!addresses.some((item) => item.id === pendingAddressId) || !operations.canCheckout([], pendingAddressId)}
                onClick={() => {
                  setAddressId(pendingAddressId)
                  setPickingAddress(undefined)
                }}
              >
                使用此地址
              </Button>
            </>
          }
        >
          {addresses.length ? (
            <fieldset className="zsd-address-options">
              <legend className="zsd-sr-only">选择收货地址</legend>
              {addresses.map((item) => (
                <label className="zsd-address-choice" key={item.id}>
                  <input
                    type="radio"
                    name={id + "-address"}
                    value={item.id}
                    checked={pendingAddressId === item.id}
                    disabled={!operations.canCheckout([], item.id)}
                    onChange={() => setPendingAddressId(item.id)}
                  />
                  <AddressChoice address={item} />
                </label>
              ))}
            </fieldset>
          ) : (
            <PersonalEmptyState compact title="暂无收货地址，请先新增。" />
          )}
        </Overlay>
      )}
      {addingAddress && (
        <AddressEditor
          api={api}
          operations={operations}
          addresses={addresses}
          returnFocus={addingAddress}
          onClose={() => setAddingAddress(undefined)}
          onSaved={(savedId) => {
            setAddressId(savedId ?? null)
            data.refresh()
            setAddingAddress(undefined)
            setPickingAddress(undefined)
          }}
          notify={notify}
        />
      )}
    </>
  )
}
