import { useEffect, useRef, useState } from "react"
import { PluginApiError, request } from "./api"
import { CoursewarePicker } from "./courseware-picker"
import { operationId as newOperationId } from "./operation-id"
import type { Booking, Courseware, Operation, PluginContext } from "./types"

export function BookedCoursewareChange({
  booking,
  context,
  bindingRevision,
  onClose,
  onChanged,
  onUnresolved,
}: {
  booking: Booking
  context: PluginContext
  bindingRevision: number
  onClose(): void
  onChanged(updated: Booking, previousCoursewareId: string): void
  onUnresolved(): void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [pending, setPending] = useState<string | null>(null)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  function close() {
    if (pending) onUnresolved()
    onClose()
  }

  async function submit(course?: Courseware) {
    if (inFlight.current || (course ? pending : !pending)) return
    const operationId = pending ?? newOperationId()
    const active = () => mounted.current && !context.signal.aborted
    inFlight.current = true
    setBusy(true)
    setError("")
    try {
      const result = course
        ? await request<Operation>(
            context,
            `bookings/${encodeURIComponent(booking.key)}/courseware`,
            {
              method: "PUT",
              body: {
                operationId,
                bindingRevision,
                snapshotVersion: booking.snapshotVersion,
                coursewareId: course.id,
              },
            },
          )
        : await request<Operation>(context, `operations/${operationId}`)
      if (!active()) return
      const updated = result.result?.booking
      const previousCoursewareId = result.result?.previousCoursewareId
      if (result.state === "succeeded" && updated?.key === booking.key && previousCoursewareId) {
        onChanged(updated, previousCoursewareId)
        return
      }
      const failed = result.state === "failed" || result.state === "cancelled"
      setPending(failed ? null : result.operationId)
      setError(result.message || "课件更换结果待核对。")
    } catch (error) {
      if (!active()) return
      setError((error as Error).message)
      if (error instanceof PluginApiError && error.operationId) setPending(error.operationId)
      else if (!(error instanceof PluginApiError) || error.code === "RESULT_UNCERTAIN")
        setPending(operationId)
    } finally {
      inFlight.current = false
      if (active()) setBusy(false)
    }
  }

  return (
    <CoursewarePicker
      context={context}
      booking={booking}
      busy={busy}
      externalError={error}
      pending={pending !== null}
      onReconcile={() => void submit()}
      onClose={close}
      onUse={(course) => void submit(course)}
    />
  )
}
