import { useEffect, useRef, useState } from "react"
import { Badge } from "@shared/components/ui/badge"
import { request } from "./api"
import { BookedCoursewareChange } from "./booked-courseware-change"
import { BookingCancellation } from "./booking-cancellation"
import { fmtFull } from "./calendar-date"
import { ResourceViewer } from "./profile-and-account"
import type { Booking, PluginContext, Resource } from "./types"
import { Avatar, Button, Notice, Overlay, teacherName } from "./ui"

export function BookingDetails({
  booking,
  trigger,
  context,
  bindingRevision,
  onClose,
  onCancelled,
  onCoursewareChanged,
  onOperationUnresolved,
}: {
  booking: Booking
  trigger: HTMLButtonElement
  context: PluginContext
  bindingRevision: number
  onClose(): void
  onCancelled(): void
  onCoursewareChanged(updated: Booking, previousCoursewareId: string): void
  onOperationUnresolved(): void
}) {
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [changingCourseware, setChangingCourseware] = useState(false)
  const [showChangeHelp, setShowChangeHelp] = useState(false)
  const [pdfLoading, setPdfLoading] = useState(false)
  const [pdfMessage, setPdfMessage] = useState("")
  const [pdfError, setPdfError] = useState("")
  const [files, setFiles] = useState<Resource[]>([])
  const [resource, setResource] = useState<Resource | null>(null)
  const mounted = useRef(true)
  const loading = useRef(false)
  const cancelled = useRef(false)
  const dayCell = useRef(trigger.closest<HTMLElement>("[data-cell-day]"))
  const upcoming = booking.status === "upcoming"
  const canCancel = upcoming && !!booking.actions.cancel?.allowed
  const canChange = upcoming && !!booking.actions.changeCourseware?.allowed
  const canView = !!booking.cid && booking.actions.materials?.allowed !== false
  const date = booking.startsAt?.slice(0, 10)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  function dismiss() {
    mounted.current = false
    onClose()
  }

  async function findPdf() {
    if (loading.current || !canView) return
    loading.current = true
    setPdfLoading(true)
    const current = () => mounted.current && !context.signal.aborted
    try {
      const result = await request<{ items: Resource[] }>(
        context,
        `bookings/${encodeURIComponent(booking.key)}/resources`,
      )
      if (!current()) return
      const pdfs = result.items.filter((item) => item.mimeType === "application/pdf")
      setPdfMessage("")
      setPdfError("")
      setFiles(pdfs.length > 1 ? pdfs : [])
      if (pdfs.length === 1) setResource(pdfs[0])
      else if (!pdfs.length) {
        const instructions = result.items.find((item) => item.instructions || item.reason)
        setPdfMessage(
          instructions?.instructions || instructions?.reason || "该课程暂无可预览的 PDF。",
        )
      }
    } catch (error) {
      if (current()) {
        setFiles([])
        setPdfMessage("")
        setPdfError(`${(error as Error).message} 请重新点击「查看课件」。`)
      }
    } finally {
      loading.current = false
      if (current()) setPdfLoading(false)
    }
  }

  return (
    <>
      <Overlay
        title="课程详情"
        className="mison-booking-details"
        onClose={dismiss}
        restoreFocus={() => (!cancelled.current && trigger.isConnected ? trigger : dayCell.current)}
        footer={
          <>
            {upcoming ? (
              <>
                <Button
                  variant="destructive"
                  className="mison-booking-details-cancel"
                  disabled={!canCancel || pdfLoading}
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true })
                    setConfirmingCancel(true)
                  }}
                >
                  取消预约
                </Button>
                <Button
                  variant="outline"
                  disabled={pdfLoading}
                  aria-haspopup={canChange ? "dialog" : undefined}
                  aria-expanded={canChange ? undefined : showChangeHelp}
                  onClick={(event) => {
                    if (canChange) {
                      event.currentTarget.focus({ preventScroll: true })
                      setChangingCourseware(true)
                    } else setShowChangeHelp((open) => !open)
                  }}
                >
                  更换课件
                </Button>
              </>
            ) : null}
            <Button
              disabled={!canView}
              aria-busy={pdfLoading || undefined}
              aria-disabled={pdfLoading || undefined}
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true })
                void findPdf()
              }}
            >
              查看课件
            </Button>
          </>
        }
      >
        <div className="mison-booking-person">
          <Avatar name={booking.teacher.name} url={booking.teacher.avatarUrl} compact />
          <h3>{teacherName(booking.teacher.name)}</h3>
          <Badge variant="secondary">{upcoming ? "已预约" : "已上课"}</Badge>
        </div>
        <dl className="mison-booking-details-fields">
          <div>
            <dt>上课时间：</dt>
            <dd>
              <time dateTime={booking.startsAt ?? undefined}>
                {date ? `${fmtFull(date)} ` : ""}
                {booking.timeLabel || "时段待同步"}
              </time>
            </dd>
          </div>
          <div>
            <dt>课程内容：</dt>
            <dd>{booking.courseware?.title || "课程内容待同步"}</dd>
          </div>
        </dl>
        {upcoming && !canCancel ? (
          <p className="mison-caption">
            {booking.actions.cancel?.reason || "请在美森 App 确认取消规则。"}
          </p>
        ) : null}
        {showChangeHelp && !canChange ? (
          <Notice>{booking.actions.changeCourseware?.reason || "请在美森 App 更换课件。"}</Notice>
        ) : null}
        {!canView ? (
          <Notice>{booking.actions.materials?.reason || "该课程暂无可预览的 PDF。"}</Notice>
        ) : null}
        {pdfMessage ? <Notice>{pdfMessage}</Notice> : null}
        {pdfError ? <Notice error>{pdfError}</Notice> : null}
        {files.length ? (
          <div className="mison-booking-details-files" role="group" aria-label="选择课程 PDF">
            {files.map((file, index) => (
              <Button
                key={`${file.id}-${index}`}
                variant="outline"
                disabled={pdfLoading}
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true })
                  setResource(file)
                }}
              >
                {file.title}
              </Button>
            ))}
          </div>
        ) : null}
      </Overlay>
      {confirmingCancel ? (
        <BookingCancellation
          booking={booking}
          context={context}
          bindingRevision={bindingRevision}
          onClose={() => setConfirmingCancel(false)}
          onCancelled={() => {
            cancelled.current = true
            onCancelled()
          }}
          onUnresolved={onOperationUnresolved}
        />
      ) : null}
      {changingCourseware ? (
        <BookedCoursewareChange
          booking={booking}
          context={context}
          bindingRevision={bindingRevision}
          onClose={() => setChangingCourseware(false)}
          onChanged={(updated, previousCoursewareId) => {
            setFiles([])
            setPdfMessage("")
            setPdfError("")
            setChangingCourseware(false)
            onCoursewareChanged(updated, previousCoursewareId)
          }}
          onUnresolved={onOperationUnresolved}
        />
      ) : null}
      {resource ? <ResourceViewer resource={resource} onClose={() => setResource(null)} /> : null}
    </>
  )
}
