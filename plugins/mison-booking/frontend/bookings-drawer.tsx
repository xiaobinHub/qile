import { useEffect, useRef, useState } from "react"
import { Card, CardContent } from "@shared/components/ui/card"
import { loadNextBookingPage, useBookingSource } from "./booking-source"
import { Avatar, Button, Empty, Notice, Overlay, dateLabel, teacherName } from "./ui"
import type { PluginContext } from "./types"

const pageSize = 20

export function CancelledBookingsDrawer({
  context,
  bindingRevision,
  onClose,
}: {
  context: PluginContext
  bindingRevision: number
  onClose(): void
}) {
  const [limit, setLimit] = useState(pageSize)
  const listRef = useRef<HTMLElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const scope = `${context.child.id}:${bindingRevision}`
  const source = useBookingSource({
    context,
    scope,
    status: "cancelled",
    enabled: true,
    edge: null,
  })
  const loading = source.loading
  const items = source.items.filter((booking) => booking.status === "cancelled")
  const visible = items.slice(0, limit)
  const shownCount = visible.length
  const totalLoaded = items.length
  const canLoadMore = !source.error && (shownCount < totalLoaded || !source.complete)

  useEffect(() => {
    const root = listRef.current
    const end = endRef.current
    if (!root || !end || loading || !canLoadMore) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        setLimit(shownCount + pageSize)
        if (shownCount === totalLoaded) void loadNextBookingPage(context, scope, "cancelled")
      },
      { root },
    )
    observer.observe(end)
    return () => observer.disconnect()
  }, [canLoadMore, context, loading, scope, shownCount, totalLoaded])

  return (
    <Overlay title="已取消" className="mison-cancelled-bookings" drawer contained onClose={onClose}>
      <section
        ref={listRef}
        className="mison-booking-list"
        aria-label="已取消课程"
        aria-busy={loading}
      >
        {visible.map((booking) => {
          const day = booking.startsAt?.slice(0, 10)
          return (
            <Card key={booking.key} size="sm" className="mison-booking-card">
              <CardContent className="mison-booking-body">
                <p className="mison-booking-when">
                  {day ? <span>{dateLabel(day)}</span> : null}
                  <time dateTime={booking.startsAt ?? undefined}>{booking.timeLabel}</time>
                </p>
                <div className="mison-booking-person">
                  <Avatar name={booking.teacher.name} url={booking.teacher.avatarUrl} />
                  <div className="mison-booking-copy">
                    <h3>{teacherName(booking.teacher.name)}</h3>
                    <p>{booking.courseware?.title ?? "课程内容待同步"}</p>
                  </div>
                </div>
              </CardContent>
            </Card>
          )
        })}
        {!shownCount && !source.error ? (
          <Empty title={loading ? "正在加载已取消课程…" : "暂无已取消课程"} />
        ) : null}
        {source.error ? (
          <Notice error>
            <span>{source.error}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadNextBookingPage(context, scope, "cancelled", true)}
            >
              重试
            </Button>
          </Notice>
        ) : null}
        {loading && shownCount > 0 ? (
          <p className="mison-caption" role="status">正在加载更多课程…</p>
        ) : null}
        {canLoadMore ? (
          <div ref={endRef} className="mison-booking-list-end" aria-hidden="true" />
        ) : null}
      </section>
    </Overlay>
  )
}
