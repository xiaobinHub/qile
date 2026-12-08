import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { ArrowLeft } from "lucide-react"
import { AddressEditor, AddressSummary } from "./address"
import { RequestError, useResource, type LibraryApi } from "./api"
import { displayVolume } from "./library-model"
import { loanReturnPath, memberWriteError, OperationNotice, type MemberOperations } from "./member-operations"
import type { LoanKey, LoanReturnInput, PickupSlot, ReturnContext, ReturnOptions } from "./types"
import { Button, Cover, Loading, NativeSelect, Notice, Overlay, Retry } from "./ui"

const preferredLibrary = "FS001FG053"
const inspectOrderCodes = new Set([
  "ACTION_UNCONFIRMED",
  "MEMBER_TARGET_PENDING",
  "RETURN_ALREADY_BOOKED",
])

type Picker = { field: "address" | "library"; value: string; anchor: HTMLElement }
type SenderSelection = { mode: "initial"; id?: string } | { mode: "selected"; id: string } | null
type DeliveryChoice = { options: ReturnOptions; date?: string; slot?: string; couponId?: string }
type SubmissionIssue = { message: string; action?: "orders" | "reselect" }

const slotValue = ({ startTime, endTime }: PickupSlot) => `${startTime}/${endTime}`

export function ReturnPage({
  api,
  active,
  items,
  operations,
  returnFocus,
  onClose,
  onLoansChanged,
  onBooked,
  onViewOrders,
  notify,
}: {
  api: LibraryApi
  active: boolean
  items: LoanKey[]
  operations: MemberOperations
  returnFocus: HTMLElement
  onClose: () => void
  onLoansChanged: () => void
  onBooked: () => void
  onViewOrders: () => void
  notify: (message: string) => void
}) {
  const id = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const sending = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [sender, setSender] = useState<SenderSelection>({ mode: "initial" })
  const [libraryCode, setLibraryCode] = useState<string>()
  const [choice, setChoice] = useState<DeliveryChoice>()
  const [picker, setPicker] = useState<Picker>()
  const [addingAddress, setAddingAddress] = useState<{ anchor: HTMLElement; revision: number }>()
  const [issue, setIssue] = useState<SubmissionIssue>()
  const mustReselect = issue?.action === "reselect"
  const viewOrders = issue?.action === "orders"

  // Apply the save's member revision together with its confirmed ID (or manual reselection).
  const memberRevision = addingAddress?.revision ?? operations.revision
  const loadContext = useCallback(
    () => api.post<ReturnContext>("returns/context", { items }),
    [api, items, active, memberRevision],
  )
  const context = useResource(loadContext, active)
  const { addresses = [], libraries = [], items: books = [] } = context.data ?? {}
  const listedSender = addresses.find((item) => item.id === sender?.id)
  const address = sender?.mode === "initial" && (!sender.id || listedSender)
    ? addresses.find((item) => item.isDefault) ?? addresses[0]
    : listedSender
  const addressAction = address ? "更改寄件地址" : "选择寄件地址"
  const pickerAddressExists = picker?.field === "address" && addresses.some((item) => item.id === picker.value)
  const library = libraries.find((item) => item.code === (libraryCode ?? preferredLibrary)) ?? libraries[0]
  // A failed resource keeps its previous data, even when its error message is empty.
  const contextReady = active && !!context.data && !context.loading && context.error === undefined
  const selectedAddressId = contextReady ? address?.id : undefined
  const selectedLibraryCode = contextReady ? library?.code : undefined
  const loadOptions = useCallback(async () => {
    const request = { addressId: selectedAddressId, libraryCode: selectedLibraryCode }
    let result: ReturnOptions
    try {
      result = await api.post<ReturnOptions>("returns/options", request)
    } catch (cause) {
      if (cause instanceof RequestError && cause.code === "RETURN_ADDRESS_INVALID") return { request, invalidSender: cause }
      throw cause
    }
    if (
      result.address?.id !== selectedAddressId ||
      result.library?.code !== selectedLibraryCode ||
      typeof result.deliveryRevision !== "string" || !result.deliveryRevision
    ) {
      throw new RequestError("配送选项与当前选择不一致，请重新获取。", "INVALID_RESPONSE")
    }
    return { request, options: result }
  }, [api, selectedAddressId, selectedLibraryCode])
  const hasDelivery = !!selectedAddressId && !!selectedLibraryCode && !mustReselect
  const delivery = useResource(loadOptions, hasDelivery)
  const snapshot = delivery.data
  const currentDelivery = hasDelivery && !delivery.loading && delivery.error === undefined &&
    snapshot?.request.addressId === selectedAddressId && snapshot?.request.libraryCode === selectedLibraryCode
    ? snapshot : undefined
  const options = currentDelivery?.options
  const invalidSender = currentDelivery?.invalidSender
  const previewAddress = options?.address ?? address
  const previewLibrary = options?.library ?? library
  const selected = choice?.options === options ? choice : undefined
  const days = options?.days.filter((day) => day.slots.length > 0) ?? []
  const day = days.find((item) => item.date === selected?.date)
  const slot = day?.slots.find((item) => slotValue(item) === selected?.slot)
  const coupons = options?.coupons.filter((item) => item.id && item.status === "usable" && item.remaining > 0) ?? []
  const coupon = coupons.find((item) => item.id === selected?.couponId) ?? coupons[0]
  const busy = submitting || operations.busy
  const canEdit = contextReady && !busy && !issue?.action
  const canConfirmPicker = canEdit && (picker?.field !== "address" || pickerAddressExists)
  const canAddAddress = canEdit && operations.canWrite("member/addresses/save", {})
  const body: LoanReturnInput | undefined = options && slot && coupon ? {
    items,
    addressId: options.address.id,
    libraryCode: options.library.code,
    couponId: coupon.id,
    pickupStartTime: slot.startTime,
    pickupEndTime: slot.endTime,
    deliveryRevision: options.deliveryRevision,
  } : undefined
  const canSubmit = canEdit && !picker && !addingAddress && !!body && operations.canWrite(loanReturnPath, body)

  useLayoutEffect(() => {
    if (context.error !== undefined || delivery.error !== undefined) setChoice(undefined)
    if (!contextReady) return
    if (invalidSender || (sender?.id && !address)) {
      setSender(null)
      setChoice(undefined)
      if (invalidSender) {
        setIssue((previous) => previous?.action ? previous : { message: invalidSender.message.trim() || "请重新选择寄件地址。" })
        context.refresh()
      }
    } else if (sender?.mode === "initial" && address && address.id !== sender.id) {
      // Remember the displayed default so its removal cannot silently select another sender.
      setSender({ mode: "initial", id: address.id })
    }
    if (
      picker?.field === "address" && picker.value &&
      (!pickerAddressExists || (invalidSender && picker.value === address?.id))
    ) {
      setPicker({ ...picker, value: "" })
    }
  }, [contextReady, context.error, context.refresh, delivery.error, sender, address, invalidSender, picker, pickerAddressExists])

  useLayoutEffect(() => heading.current?.focus({ preventScroll: true }), [])
  useEffect(() => () => {
    if (document.activeElement === document.body && returnFocus.getClientRects().length)
      returnFocus.focus({ preventScroll: true })
  }, [returnFocus])

  function updateChoice(change: Partial<Omit<DeliveryChoice, "options">>) {
    if (!options) return
    if (sender?.mode === "initial") setSender({ mode: "selected", id: options.address.id })
    setChoice({ ...selected, ...change, options })
  }

  function applyPicker() {
    if (!picker || !canConfirmPicker) return
    const isAddress = picker.field === "address"
    const changed = picker.value !== (isAddress ? address?.id : library?.code)
    if (isAddress) setSender({ mode: "selected", id: picker.value })
    else if (changed) setLibraryCode(picker.value)
    if (changed) {
      setChoice(undefined)
      setIssue(undefined)
    }
    setPicker(undefined)
  }

  function openAddressEditor(anchor: HTMLElement) {
    setAddingAddress({ anchor, revision: operations.revision })
  }

  function finishAddressSave(savedId?: string) {
    setSender(savedId ? { mode: "selected", id: savedId } : null)
    setChoice(undefined)
    setIssue(undefined)
    setPicker(undefined)
    setAddingAddress(undefined)
    context.refresh()
  }

  async function submit() {
    if (!canSubmit || !body || sending.current) return
    sending.current = true
    setSubmitting(true)
    setIssue(undefined)
    try {
      await operations.write<{ ok: true }>(loanReturnPath, body)
      if (!api.isCurrent()) return
      notify("预约还书成功。")
      onBooked()
    } catch (cause) {
      if (!api.isCurrent()) return
      const code = cause instanceof RequestError ? cause.code : ""
      const message = memberWriteError(cause) || "预约结果待核对。"
      if (code === "RETURN_LOANS_CHANGED") {
        setIssue({ message, action: "reselect" })
        onLoansChanged()
        operations.refresh()
        context.refresh()
        return
      }
      if (inspectOrderCodes.has(code)) {
        setIssue({ message, action: "orders" })
        return
      }
      if (code === "OPERATION_IN_PROGRESS") {
        setIssue({ message })
        return
      }
      setIssue({ message: `${message} 请核对最新配送选项并重新选择上门时段。` })
      if (code === "RETURN_ADDRESS_INVALID") setSender(null)
      setChoice(undefined)
      if (code === "RETURN_ADDRESS_INVALID" || code === "RETURN_LIBRARY_INVALID") context.refresh()
      else delivery.refresh()
    } finally {
      sending.current = false
      if (api.isCurrent()) setSubmitting(false)
    }
  }

  return (
    <>
      <section className="zsd-checkout-page" aria-labelledby={id + "-title"} aria-busy={busy || undefined}>
        <header className="zsd-checkout-heading">
          <div className="zsd-checkout-heading-row">
            <Button
              variant="outline"
              size="icon"
              className="zsd-checkout-back"
              aria-label="返回当前借阅"
              title="返回当前借阅"
              disabled={busy}
              onClick={onClose}
            >
              <ArrowLeft aria-hidden="true" />
            </Button>
            <h2 id={id + "-title"} ref={heading} tabIndex={-1}>确认还书</h2>
          </div>
        </header>
        <div className="zsd-scroll zsd-checkout-body zsd-return-body">
          <OperationNotice
            operations={operations}
            onViewReturns={busy || viewOrders ? undefined : onViewOrders}
          />
          {issue && (
            <Notice error={!viewOrders}>
              <div className="zsd-spread">
                <span>{issue.message}</span>
                {viewOrders && <Button variant="outline" onClick={onViewOrders}>查看还回单</Button>}
              </div>
            </Notice>
          )}
          {context.loading && <Loading label="正在读取还书确认信息…" />}
          {context.error !== undefined && !mustReselect && (
            <Retry message={context.error.trim() || "还书确认信息加载失败。"} onRetry={context.refresh} />
          )}
          {context.data && (
            <div className="zsd-return-layout">
              <div className="zsd-checkout-main">
                <section className="zsd-box zsd-return-card" aria-label="寄件地址">
                  <div className="zsd-spread">
                    <h3>寄件地址</h3>
                    <Button
                      variant="outline"
                      className={addresses.length ? "zsd-return-change" : undefined}
                      disabled={addresses.length ? !canEdit : !canAddAddress}
                      onClick={(event) => addresses.length
                        ? setPicker({ field: "address", value: address?.id ?? "", anchor: event.currentTarget })
                        : openAddressEditor(event.currentTarget)
                      }
                    >
                      {addresses.length ? addressAction : "新增地址"}
                    </Button>
                  </div>
                  {previewAddress ? (
                    <AddressSummary address={previewAddress} />
                  ) : (
                    <p className="zsd-muted">{addresses.length ? "请选择寄件地址和上门时段。" : "请新增寄件地址。"}</p>
                  )}
                </section>
                <section className="zsd-box zsd-return-card" aria-label="收件书库">
                  <div className="zsd-spread">
                    <h3>收件书库</h3>
                    {library && (
                      <Button
                        variant="outline"
                        className="zsd-return-change"
                        disabled={!canEdit}
                        onClick={(event) => setPicker({ field: "library", value: library.code, anchor: event.currentTarget })}
                      >
                        更改收件书库
                      </Button>
                    )}
                  </div>
                  {previewLibrary ? (
                    <div className="zsd-address-summary">
                      <strong>{previewLibrary.name}</strong>
                      <div className="zsd-address-title zsd-muted">
                        <span>{previewLibrary.contactName}</span>
                        <span>{previewLibrary.contactPhone}</span>
                      </div>
                      <p>{previewLibrary.address}</p>
                    </div>
                  ) : <p className="zsd-muted">暂无可收件的书库。</p>}
                </section>
                <section className="zsd-box zsd-return-card" aria-label="期望上门时间">
                  <h3>期望上门时间</h3>
                  {delivery.loading && <Loading label="正在核对配送选项…" />}
                  {hasDelivery && delivery.error !== undefined && (
                    <Retry message={delivery.error.trim() || "配送选项加载失败。"} onRetry={context.refresh} />
                  )}
                  {options ? days.length ? (
                    <div className="zsd-form-columns">
                      <label className="zsd-return-field">
                        <span>上门日期</span>
                        <NativeSelect
                          value={day?.date ?? ""}
                          disabled={!canEdit}
                          onChange={(event) => updateChoice({ date: event.target.value, slot: undefined })}
                        >
                          <option value="">选择日期</option>
                          {days.map(({ date }) => <option key={date} value={date}>{date}</option>)}
                        </NativeSelect>
                      </label>
                      <label className="zsd-return-field">
                        <span>上门时段</span>
                        <NativeSelect
                          value={slot ? slotValue(slot) : ""}
                          disabled={!canEdit || !day}
                          onChange={(event) => updateChoice({ slot: event.target.value })}
                        >
                          <option value="">选择时段</option>
                          {day?.slots.map((item) => (
                            <option key={slotValue(item)} value={slotValue(item)}>
                              {item.startTime.slice(11, 16)}–{item.endTime.slice(11, 16)}
                            </option>
                          ))}
                        </NativeSelect>
                      </label>
                    </div>
                  ) : <p className="zsd-muted">暂无可预约的上门时段。</p> : null}
                </section>
                {options && (coupon ? (
                  <section className="zsd-box zsd-return-card" aria-label="免邮券">
                    <h3 id={id + "-coupon-label"}>免邮券</h3>
                    {coupons.length > 1 ? (
                      <NativeSelect
                        aria-labelledby={id + "-coupon-label"}
                        value={coupon.id}
                        disabled={!canEdit}
                        onChange={(event) => updateChoice({ couponId: event.target.value })}
                      >
                        {coupons.map((item) => (
                          <option key={item.id} value={item.id}>{item.title} · 剩余 {item.remaining} 张</option>
                        ))}
                      </NativeSelect>
                    ) : <p>{coupon.title} · 剩余 {coupon.remaining} 张</p>}
                  </section>
                ) : (
                  <Notice>当前配送选项暂无可用免邮券。付费预约请前往佛山图书馆官方小程序。</Notice>
                ))}
              </div>
              <section className="zsd-box zsd-return-card" aria-label="待还图书">
                <h3>待还图书</h3>
                <ul className="zsd-checkout-books" role="list">
                  {books.map((book) => {
                    const volume = displayVolume(book.volume)
                    return (
                      <li key={book.barcode} className="zsd-checkout-book">
                        <Cover className="zsd-cart-cover" url={book.cover} />
                        <div className="zsd-cart-copy">
                          <h4>
                            {book.title || "未命名图书"}
                            {volume && volume !== "全册" && <span className="zsd-cart-volume"> · {volume}</span>}
                          </h4>
                          <span>作者 {book.author || "未提供"}</span>
                          <span>图书条码 {book.barcode}</span>
                          <span>出版社 {book.publisher || "未提供"}</span>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </section>
            </div>
          )}
        </div>
        <footer className="zsd-checkout-actions zsd-return-footer">
          <div className="zsd-wrap zsd-action-summary">
            <span>已选 <strong>{items.length}</strong> 册</span>
            {coupon && !viewOrders && <span>快递费 <strong>¥0.00</strong></span>}
          </div>
          <Button disabled={!canSubmit} onClick={() => void submit()}>
            {submitting ? "正在提交…" : "提交预约"}
          </Button>
        </footer>
      </section>
      {picker && (
        <Overlay
          title={picker.field === "address" ? addressAction : "更改收件书库"}
          returnFocus={picker.anchor}
          onClose={() => setPicker(undefined)}
          actions={(
            <>
              {picker.field === "address" && (
                <Button variant="outline" disabled={!canAddAddress} onClick={(event) => openAddressEditor(event.currentTarget)}>
                  新增地址
                </Button>
              )}
              <Button disabled={!canConfirmPicker} onClick={applyPicker}>确定</Button>
            </>
          )}
        >
          {picker.field === "address" ? (
            <label className="zsd-return-field">
              <span>寄件地址</span>
              <NativeSelect
                value={pickerAddressExists ? picker.value : ""}
                disabled={!canEdit}
                onChange={(event) => setPicker({ ...picker, value: event.target.value })}
              >
                <option value="" disabled>请选择寄件地址</option>
                {addresses.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} · {[item.city, item.area, item.town, item.detail].filter(Boolean).join(" ")}
                  </option>
                ))}
              </NativeSelect>
            </label>
          ) : (
            <fieldset className="zsd-address-options" disabled={!canEdit}>
              <legend className="zsd-sr-only">收件书库</legend>
              {libraries.map((item) => (
                <label className="zsd-address-choice" key={item.code}>
                  <input
                    type="radio"
                    name={id + "-return-library"}
                    value={item.code}
                    checked={picker.value === item.code}
                    onChange={() => setPicker({ ...picker, value: item.code })}
                  />
                  <span>{item.name}</span>
                </label>
              ))}
            </fieldset>
          )}
        </Overlay>
      )}
      {addingAddress && (
        <AddressEditor
          api={api}
          operations={operations}
          addresses={addresses}
          returnFocus={addingAddress.anchor}
          onClose={() => {
            // A pending create can finish after its editor has closed.
            const pendingCreate = operations.pending.some(({ path, targets }) =>
              path === "member/addresses/save" && (!targets || targets.some((target) => !target.id)),
            )
            if (pendingCreate) finishAddressSave()
            else setAddingAddress(undefined)
          }}
          onSaved={finishAddressSave}
          notify={notify}
        />
      )}
    </>
  )
}
