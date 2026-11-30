import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { CalendarX, ChevronLeft, ChevronRight, ListOrdered, RefreshCw } from "lucide-react"
import { Avatar, Button, Notice } from "./ui"
import { BookingDetails } from "./booking-details"
import { BookingOrder } from "./booking-order"
import {
  ContinuousMonthCalendar,
  monthWindow,
  monthWindowDates,
  type CalendarPosition,
} from "./calendar-views"
import { fmtFull, parseDate, rangeDates, shiftMonth } from "./calendar-date"
import { reloadBookingSource, updateBookingCourseware, useBookingSource } from "./booking-source"
import type { Booking, PluginContext } from "./types"

const labels = { upcoming: "已预约", completed: "已上课" }

function Lesson({
  booking,
  onOpen,
}: {
  booking: Booking
  onOpen(booking: Booking, trigger: HTMLButtonElement): void
}) {
  const status = booking.status === "completed" ? "completed" : "upcoming"
  const name = booking.teacher.name.replace(/\s*老师\s*$/, "").trim() || "未命名"
  const title = booking.courseware?.title || "暂无课件名称"
  return (
    <button
      type="button"
      className="mison-calendar-lesson"
      data-status={status}
      data-booking-key={booking.key}
      title={`${name} · ${booking.timeLabel} · ${title} · ${labels[status]}`}
      aria-label={`查看课程详情：${name}，${booking.timeLabel}，${title}，${labels[status]}`}
      aria-haspopup="dialog"
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true })
        onOpen(booking, event.currentTarget)
      }}
    >
      <Avatar name={booking.teacher.name} url={booking.teacher.avatarUrl} compact />
      <span className="mison-calendar-lesson-copy">
        <strong>{name}</strong>
        <time dateTime={booking.startsAt ?? undefined}>{booking.timeLabel}</time>
        <span className="mison-calendar-courseware">{title}</span>
      </span>
    </button>
  )
}

export function CourseCalendar({
  context,
  bindingRevision,
  serverDate,
  active,
  orderAvailable,
  onCancelledBookings,
  onScheduleChanged,
  onOperationUnresolved,
}: {
  context: PluginContext
  bindingRevision: number
  serverDate: string
  active: boolean
  orderAvailable: boolean
  onCancelledBookings(): void
  onScheduleChanged(): void
  onOperationUnresolved(): void
}) {
  const [selection, setSelection] = useState<{
    booking: Booking
    trigger: HTMLButtonElement
  } | null>(null)
  const [ordering, setOrdering] = useState(false)
  useEffect(() => {
    if (!active) {
      setSelection(null)
      setOrdering(false)
    }
  }, [active])
  const [cursor, setCursor] = useState(serverDate)
  const [navigation, setNavigation] = useState(0)
  const [visibleMonth, setVisibleMonth] = useState(serverDate.slice(0, 7))
  const [monthRange, setMonthRange] = useState(() => monthWindowDates(monthWindow(serverDate)))
  const monthPosition = useRef<CalendarPosition | undefined>(undefined)
  const { from, to } = monthRange
  const scope = `${context.child.id}:${bindingRevision}`
  const upcoming = useBookingSource({
    context,
    scope,
    status: "upcoming",
    enabled: active,
    edge: to,
  })
  const completed = useBookingSource({
    context,
    scope,
    status: "completed",
    enabled: active,
    edge: from,
  })
  const loading = upcoming.loading || completed.loading
  const byDay = useMemo(() => {
    const result = new Map<string, Booking[]>()
    for (const item of [...upcoming.items, ...completed.items].sort((a, b) =>
      (a.startsAt ?? "").localeCompare(b.startsAt ?? ""),
    )) {
      const date = item.startsAt!.slice(0, 10)
      const items = result.get(date) ?? []
      items.push(item)
      result.set(date, items)
    }
    return result
  }, [upcoming.items, completed.items])
  const selectedBooking =
    selection &&
    (byDay
      .get(selection.booking.startsAt?.slice(0, 10) ?? "")
      ?.find((item) => item.key === selection.booking.key) ??
      selection.booking)
  const onRange = useCallback(
    (from: string, to: string) =>
      setMonthRange((old) => (old.from === from && old.to === to ? old : { from, to })),
    [],
  )
  const onMonth = useCallback((month: string) => setVisibleMonth(month), [])
  const empty =
    !loading &&
    !upcoming.error &&
    !completed.error &&
    ![...byDay.entries()].some(([date, items]) => items.length && date.startsWith(visibleMonth))
  function move(amount: number) {
    monthPosition.current = undefined
    const month = shiftMonth(visibleMonth, amount)
    setVisibleMonth(month)
    setCursor(month + "-01")
    setNavigation((value) => value + 1)
  }
  return (
    <section
      className="mison-course-calendar"
      aria-label="课程日历"
      aria-busy={loading}
      data-calendar-mode="month"
    >
      <div className="mison-calendar-toolbar">
        <h2>{`${visibleMonth.slice(0, 4)}年${Number(visibleMonth.slice(5, 7))}月`}</h2>
        <div className="mison-calendar-navigation">
          <Button variant="outline" size="icon" aria-label="上个月" onClick={() => move(-1)}>
            <ChevronLeft />
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              monthPosition.current = undefined
              setVisibleMonth(serverDate.slice(0, 7))
              setCursor(serverDate)
              setNavigation((value) => value + 1)
            }}
          >
            今天
          </Button>
          <Button variant="outline" size="icon" aria-label="下个月" onClick={() => move(1)}>
            <ChevronRight />
          </Button>
        </div>
        <div className="mison-calendar-legend" aria-label="课程状态图例">
          <span data-status="completed">已上课</span>
          <span data-status="upcoming">已预约</span>
        </div>
        <div className="mison-calendar-actions">
          <Button
            variant="outline"
            aria-haspopup="dialog"
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true })
              onCancelledBookings()
            }}
          >
            <CalendarX />
            已取消
          </Button>
          {orderAvailable ? (
            <Button
              variant="outline"
              aria-haspopup="dialog"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true })
                setOrdering(true)
              }}
            >
              <ListOrdered />
              排序
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon"
            aria-label="刷新课程"
            disabled={loading}
            onClick={() => reloadBookingSource(scope, ["upcoming", "completed"])}
          >
            <RefreshCw />
          </Button>
        </div>
      </div>
      <div className="mison-calendar-feedback" aria-live="polite">
        {(
          [
            ["upcoming", upcoming],
            ["completed", completed],
          ] as const
        ).map(([status, state]) =>
          state.error ? (
            <Notice key={status} error>
              {labels[status]}课程读取失败：{state.error}
              <Button variant="outline" onClick={() => reloadBookingSource(scope, [status])}>
                重试{labels[status]}课程
              </Button>
            </Notice>
          ) : null,
        )}
        {empty ? <p className="mison-caption">本月暂无已上课或已预约的课程。</p> : null}
      </div>
      <ContinuousMonthCalendar
        target={cursor}
        navigation={navigation}
        active={active}
        savedPosition={monthPosition.current}
        onPosition={(position) => {
          monthPosition.current = position
        }}
        onMonth={onMonth}
        onRangeChange={onRange}
      >
        {(from, to) =>
          rangeDates(from, to).map((date) => (
            <div
              key={date}
              data-cell-day={date}
              role="group"
              tabIndex={-1}
              aria-label={fmtFull(date)}
              className={`mison-calendar-month-cell${parseDate(date).getDay() % 6 === 0 ? " mison-calendar-weekend" : ""}${date === serverDate ? " mison-calendar-today" : ""}`}
            >
              <div className="mison-calendar-day">
                <span>
                  {date.endsWith("-01")
                    ? `${Number(date.slice(5, 7))}月1日`
                    : Number(date.slice(8))}
                </span>
              </div>
              <div className="mison-calendar-lessons">
                {(byDay.get(date) ?? []).map((booking) => (
                  <Lesson
                    key={booking.key}
                    booking={booking}
                    onOpen={(booking, trigger) => setSelection({ booking, trigger })}
                  />
                ))}
              </div>
            </div>
          ))
        }
      </ContinuousMonthCalendar>
      {active && ordering && orderAvailable ? (
        <BookingOrder
          context={context}
          bindingRevision={bindingRevision}
          onClose={() => setOrdering(false)}
          onSorted={(keys) => {
            reloadBookingSource(scope, ["upcoming"], keys)
            onScheduleChanged()
          }}
          onUnresolved={onOperationUnresolved}
        />
      ) : null}
      {active && selection && selectedBooking ? (
        <BookingDetails
          booking={selectedBooking}
          trigger={selection.trigger}
          context={context}
          bindingRevision={bindingRevision}
          onClose={() => setSelection(null)}
          onCancelled={() => {
            setSelection((current) => (current === selection ? null : current))
            onScheduleChanged()
          }}
          onCoursewareChanged={(updated, previousCoursewareId) => {
            updateBookingCourseware(scope, updated, previousCoursewareId)
            setSelection((current) =>
              current?.booking.key === updated.key ? { ...current, booking: updated } : current,
            )
            onScheduleChanged()
          }}
          onOperationUnresolved={onOperationUnresolved}
        />
      ) : null}
    </section>
  )
}
