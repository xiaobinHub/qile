import { useEffect, useId, useRef, useState } from "react"
import { Checkbox } from "@shared/components/ui/checkbox"
import { PluginApiError, request } from "./api"
import { loadNextBookingPage, reloadBookingSource, useBookingSource } from "./booking-source"
import { fmtFull } from "./calendar-date"
import { operationId as newOperationId } from "./operation-id"
import { Avatar, Button, Empty, Notice, Overlay } from "./ui"
import type { Booking, Operation, PluginContext } from "./types"

const maxBookings = 50
type OrderItem = { bookingKey: string; snapshotVersion: string }
type OrderReceipt = { operationId: string; bookingKeys: string[] }

export function BookingOrder({
  context,
  bindingRevision,
  onClose,
  onSorted,
  onUnresolved,
}: {
  context: PluginContext
  bindingRevision: number
  onClose(): void
  onSorted(bookingKeys: string[]): void
  onUnresolved(): void
}) {
  const scope = `${context.child.id}:${bindingRevision}`
  const source = useBookingSource({ context, scope, status: "upcoming", enabled: true, edge: null })
  const [selected, setSelected] = useState(() => new Map<string, string>())
  const [pending, setPending] = useState<OrderReceipt | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const inFlight = useRef(false)
  const mounted = useRef(true)
  const id = useId()
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const eligible = source.items.filter((booking) => booking.actions.adjustOrder?.allowed)
  const isSelected = (booking: Booking) => selected.get(booking.key) === booking.snapshotVersion
  const choices = eligible.filter(isSelected)
  const lessonCount = choices.reduce((total, booking) => total + (booking.lessonCount ?? 1), 0)
  const allSelected = eligible.length > 0 && choices.length === eligible.length
  const locked = busy || pending !== null

  function toggle(booking: Booking, checked: boolean) {
    setSelected((previous) => {
      const next = new Map(previous)
      if (checked) next.set(booking.key, booking.snapshotVersion)
      else next.delete(booking.key)
      return next
    })
  }

  function close() {
    if (pending) onUnresolved()
    onClose()
  }

  async function run(receipt: OrderReceipt, items?: OrderItem[]) {
    if (inFlight.current) return
    const active = () => mounted.current && !context.signal.aborted
    inFlight.current = true
    setBusy(true)
    setError("")
    try {
      const result = items
        ? await request<Operation>(context, "bookings/adjust-order", {
            method: "POST",
            body: { operationId: receipt.operationId, bindingRevision, items },
          })
        : await request<Operation>(context, `operations/${receipt.operationId}`)
      if (!active()) return
      const bookingKeys = result.result?.bookingKeys ?? receipt.bookingKeys
      if (result.state === "succeeded") {
        onSorted(bookingKeys)
        context.notify(result.message || "课程已排序。")
        onClose()
        return
      }
      const failed = result.state === "failed" || result.state === "cancelled"
      setPending(failed ? null : { operationId: result.operationId, bookingKeys })
      setError(result.message || "排序结果待核对，请在美森 App 确认课件顺序。")
      if (!items && !failed) reloadBookingSource(scope, ["upcoming"], bookingKeys)
    } catch (reason) {
      if (!active()) return
      setError((reason as Error).message)
      if (items && (!(reason instanceof PluginApiError) || reason.operationId || reason.code === "RESULT_UNCERTAIN")) {
        setPending({
          ...receipt,
          operationId: reason instanceof PluginApiError ? (reason.operationId ?? receipt.operationId) : receipt.operationId,
        })
      }
    } finally {
      inFlight.current = false
      if (active()) setBusy(false)
    }
  }

  function submit() {
    if (locked || !choices.length) return
    const items = choices.map(({ key, snapshotVersion }) => ({ bookingKey: key, snapshotVersion }))
    void run({ operationId: newOperationId(), bookingKeys: items.map((item) => item.bookingKey) }, items)
  }

  return (
    <Overlay
      title="课程排序"
      drawer
      contained
      busy={busy}
      onClose={close}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={close}>
            退出排序
          </Button>
          <Button disabled={locked || !choices.length} onClick={submit}>
            {busy && !pending ? "排序中…" : "一键排序"}
          </Button>
        </>
      }
    >
      <div className="mison-booking-order-tools">
        <Checkbox
          id={`${id}-all`}
          checked={allSelected || (choices.length ? "indeterminate" : false)}
          disabled={locked || !eligible.length || eligible.length > maxBookings}
          onCheckedChange={(checked) =>
            setSelected(new Map(checked === true ? eligible.map((booking) => [booking.key, booking.snapshotVersion]) : []))
          }
        />
        <label htmlFor={`${id}-all`}>{source.complete ? "全选" : "全选已加载预约"}</label>
        <small role="status">已选 {lessonCount} 节</small>
      </div>
      {eligible.length > maxBookings ? <p className="mison-caption">每次最多选择 {maxBookings} 笔预约。</p> : null}
      {source.error || error ? (
        <Notice error>
          <span>{error || source.error}</span>
          {pending ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(pending)}>
              {busy ? "核对中…" : "核对排序结果"}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={busy || source.loading}
              onClick={() => {
                setError("")
                reloadBookingSource(scope, ["upcoming"])
              }}
            >
              刷新预约
            </Button>
          )}
        </Notice>
      ) : null}
      <section className="mison-booking-list" aria-label="预约课程" aria-busy={source.loading}>
        {source.items.map((booking) => {
          const checked = booking.actions.adjustOrder?.allowed === true && isSelected(booking)
          const checkboxId = `${id}-${booking.key}`
          return (
            <div key={booking.key} className="mison-booking-order-item" data-selected={checked}>
              <Checkbox
                id={checkboxId}
                checked={checked}
                disabled={locked || !booking.actions.adjustOrder?.allowed || (!checked && choices.length >= maxBookings)}
                onCheckedChange={(value) => toggle(booking, value === true)}
              />
              <label htmlFor={checkboxId}>
                <Avatar name={booking.teacher.name} url={booking.teacher.avatarUrl} compact />
                <span>
                  <strong>{booking.courseware?.title ?? "课程内容待同步"}</strong>
                  <small>
                    {booking.teacher.name} · {booking.startsAt ? fmtFull(booking.startsAt.slice(0, 10)) : ""} {booking.timeLabel}
                    {booking.lessonCount ? ` · ${booking.lessonCount} 节` : ""}
                  </small>
                  {booking.actions.adjustOrder?.reason ? <small>{booking.actions.adjustOrder.reason}</small> : null}
                </span>
              </label>
            </div>
          )
        })}
        {!source.items.length ? (
          <Empty title={source.loading ? "正在加载预约…" : source.error ? "预约读取失败" : "暂无已预约课程"} />
        ) : null}
        {!source.complete && !source.error && source.items.length ? (
          <Button
            variant="outline"
            disabled={locked || source.loading}
            onClick={() => void loadNextBookingPage(context, scope, "upcoming")}
          >
            {source.loading ? "加载中…" : "加载更多预约"}
          </Button>
        ) : null}
      </section>
    </Overlay>
  )
}
