import { useRef, useState } from "react"
import { PluginApiError, request } from "./api"
import { reloadBookingSource } from "./booking-source"
import { fmtFull } from "./calendar-date"
import { operationId as newOperationId } from "./operation-id"
import type { Booking, Operation, PluginContext } from "./types"
import { Button, Notice, Overlay, teacherName } from "./ui"

export function BookingCancellation({
  booking,
  context,
  bindingRevision,
  onClose,
  onCancelled,
  onUnresolved,
}: {
  booking: Booking
  context: PluginContext
  bindingRevision: number
  onClose(): void
  onCancelled(): void
  onUnresolved?(): void
}) {
  const [operationId, setOperationId] = useState(newOperationId)
  const [message, setMessage] = useState("")
  const [uncertain, setUncertain] = useState(false)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const lessonCount = booking.lessonCount ?? booking.courseware?.id.split(",").length ?? 1
  const grouped = lessonCount > 1
  const date = booking.startsAt?.slice(0, 10)

  function dismiss() {
    if (uncertain) onUnresolved?.()
    onClose()
  }

  async function cancelOrCheck(checking = false) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setMessage("")
    try {
      const result = checking
        ? await request<Operation>(context, `operations/${operationId}`)
        : await request<Operation>(context, `bookings/${encodeURIComponent(booking.key)}/cancel`, {
            method: "POST",
            body: {
              operationId,
              bindingRevision,
              snapshotVersion: booking.snapshotVersion,
              adjustLessons: false,
            },
          })
      if (context.signal.aborted) return
      if (result.state === "succeeded") {
        reloadBookingSource(`${context.child.id}:${bindingRevision}`, ["upcoming", "cancelled"])
        onCancelled()
        return
      }
      const failed = result.state === "failed" || result.state === "cancelled"
      setMessage(result.message || "取消结果待核对。")
      setUncertain(!failed)
      setOperationId(failed ? newOperationId() : result.operationId)
    } catch (error) {
      if (context.signal.aborted) return
      setMessage((error as Error).message)
      if (error instanceof PluginApiError && error.operationId) {
        setOperationId(error.operationId)
        setUncertain(true)
      } else if (!checking) {
        setUncertain(!(error instanceof PluginApiError) || error.code === "RESULT_UNCERTAIN")
      }
    } finally {
      inFlight.current = false
      if (!context.signal.aborted) setBusy(false)
    }
  }

  return (
    <Overlay
      confirm
      title="确认取消预约"
      busy={busy}
      onClose={dismiss}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={dismiss}>
            我再想想
          </Button>
          <Button
            variant="destructive"
            disabled={busy || uncertain}
            onClick={() => void cancelOrCheck()}
          >
            {busy ? "处理中…" : grouped ? "取消整组预约" : "确认取消"}
          </Button>
          {uncertain ? (
            <Button variant="outline" disabled={busy} onClick={() => void cancelOrCheck(true)}>
              核对取消结果
            </Button>
          ) : null}
        </>
      }
    >
      <p>
        {teacherName(booking.teacher.name)}
        {date ? ` · ${fmtFull(date)}` : ""}
      </p>
      <p>{booking.timeLabel}</p>
      <p>{booking.courseware?.title}</p>
      {grouped ? <p>本次将取消这笔预约的全部 {lessonCount} 节课时。</p> : null}
      {booking.lessonTimes?.length ? (
        <ul className="mison-cancellation-times">
          {booking.lessonTimes.map((time) => (
            <li key={time}>{time}</li>
          ))}
        </ul>
      ) : null}
      {message ? <Notice error>{message}</Notice> : null}
    </Overlay>
  )
}
