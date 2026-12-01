import { Tabs, TabsList, TabsTrigger, TabsContent } from "@shared/components/ui/tabs"
import { CourseCalendar } from "./course-calendar"
import { AutoBooking } from "./auto-booking"
import { clearBookingSource, reloadBookingSource, updateBookingCourseware } from "./booking-source"
import { operationId as newOperationId } from "./operation-id"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Card, CardHeader, CardContent } from "@shared/components/ui/card"
import { Skeleton } from "@shared/components/ui/skeleton"
import { Badge } from "@shared/components/ui/badge"
import { Separator } from "@shared/components/ui/separator"
import { RefreshCw, Settings } from "lucide-react"
import {
  courseSyncChanged,
  createDraft,
  getBootstrap,
  getSchedule,
  getTeachers,
  onConnectionExpired,
  PluginApiError,
  request,
  runCourseSync,
} from "./api"
import { Button, Empty, Notice, Overlay, minutes } from "./ui"
import {
  TeacherFilterBar,
  TeacherList,
  emptyFilters,
  type Filters,
  type TeacherListHandle,
} from "./teacher-list"
import { SchedulePanel, type Step } from "./schedule-panel"
import { CancelledBookingsDrawer } from "./bookings-drawer"
import { CoursewarePicker } from "./courseware-picker"
import { LoginForm } from "./login-form"
import { AccountDialog, ProfileDrawer, ResourceViewer } from "./profile-and-account"
import { PageActiveContext } from "./contexts"
import type {
  Bootstrap,
  Connection,
  Courseware,
  Draft,
  Operation,
  PluginContext,
  Resource,
  Teacher,
  TeacherFilters,
  TeacherSchedule,
} from "./types"

type Switch = { teacher: Teacher; date?: string }

function StartupSkeleton() {
  return (
    <div className="mison-startup" role="status" aria-busy="true">
      <p className="sr-only">正在加载美森约课</p>
      <div className="mison-startup-header">
        <Skeleton className="h-8 w-28" />
        <Skeleton className="h-8 w-24" />
        <Skeleton className="ml-auto size-9 rounded-full" />
      </div>
      <div className="mison-startup-filters">
        <Skeleton className="h-9 w-[200px]" />
        <Skeleton className="h-9 w-[200px]" />
        <Skeleton className="h-9 w-[200px]" />
        <Skeleton className="ml-auto h-9 w-16" />
      </div>
      <div className="mison-startup-heading">
        <Skeleton className="h-6 w-32" />
      </div>
      <div className="mison-startup-grid">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="mison-startup-card">
            <Skeleton className="size-20 rounded-full" />
            <div className="mison-startup-copy">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-28" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export function App({ context }: { context: PluginContext }) {
  const [view, setView] = useState("teachers")
  const [calendarVisited, setCalendarVisited] = useState(false)
  const [autoBookingVisited, setAutoBookingVisited] = useState(false)
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null),
    [bootstrapError, setBootstrapError] = useState("")
  const [teachers, setTeachers] = useState<Teacher[]>([]),
    [teacher, setTeacher] = useState<Teacher | null>(null)
  const [filters, setFilters] = useState<Filters>(emptyFilters),
    [options, setOptions] = useState<TeacherFilters | null>()
  const [search, setSearch] = useState(""),
    [refresh, setRefresh] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null),
    [total, setTotal] = useState<number | null>(null)
  const [listLoading, setListLoading] = useState(false),
    [teacherListRevision, setTeacherListRevision] = useState<number | null>(null),
    [listEpoch, setListEpoch] = useState(0),
    [error, setError] = useState("")
  const [expanded, setExpanded] = useState(false),
    [schedule, setSchedule] = useState<TeacherSchedule | null>(null)
  const [scheduleLoading, setScheduleLoading] = useState(false),
    [selected, setSelected] = useState<string[]>([])
  const [scheduleRefresh, setScheduleRefresh] = useState(0)
  const [scheduleError, setScheduleError] = useState("")
  const [selectionBeforeWarning, setSelectionBeforeWarning] = useState<string[] | null>(null)
  const [coursePending, setCoursePending] = useState<string | null>(null)
  const [date, setDate] = useState<string | undefined>(),
    [step, setStep] = useState<Step>("schedule")
  const [draft, setDraft] = useState<Draft | null>(null),
    [busy, setBusy] = useState(false),
    [operation, setOperation] = useState<Operation | null>(null)
  const [favoriteBusy, setFavoriteBusy] = useState<string | null>(null)
  const [profile, setProfile] = useState<Teacher | null>(null),
    [cancelledBookingsOpen, setCancelledBookingsOpen] = useState(false)
  const [endPending, setEndPending] = useState<Operation | null>(null)
  const [accountOpen, setAccountOpen] = useState(false),
    [courseStart, setCourseStart] = useState<string | null>(null)
  const [syncError, setSyncError] = useState("")
  const [pageActive, setPageActive] = useState(() => context.isActive())
  const [resource, setResource] = useState<Resource | null>(null),
    [switchTo, setSwitchTo] = useState<Switch | null>(null)
  const listGeneration = useRef(0),
    draftOperationId = useRef<string | null>(null)
  const favoriteChanges = useRef(new Map<string, boolean>())
  const teacherList = useRef<TeacherListHandle>(null)
  const syncing = useRef<Promise<void> | null>(null),
    syncAgain = useRef(false)
  const submitId = useRef<string | null>(null),
    writeLock = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const calendarTab = useRef<HTMLButtonElement>(null)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      clearBookingSource()
    }
  }, [])
  const active = () => live.current && !context.signal.aborted

  const reloadBootstrap = useCallback(
    async ({ includeDetails = true } = {}) => {
      setBootstrapError("")
      try {
        const r = await getBootstrap(context, { includeDetails })
        if (!context.signal.aborted && live.current) setBootstrap(r)
      } catch (e) {
        if (!context.signal.aborted && live.current) setBootstrapError((e as Error).message)
      }
    },
    [context],
  )
  useEffect(() => {
    void reloadBootstrap({ includeDetails: false })
  }, [reloadBootstrap])
  useEffect(
    () =>
      onConnectionExpired(context, () => {
        clearBookingSource()
        void reloadBootstrap()
      }),
    [context, reloadBootstrap],
  )
  const connected = bootstrap?.connection.status === "connected"
  const bindingRevision = bootstrap?.connection.bindingRevision ?? 0
  const teachersReady = teacherListRevision === bindingRevision
  const syncCourses = useCallback(async () => {
    if (!live.current || context.signal.aborted) return
    if (syncing.current) {
      syncAgain.current = true
      return syncing.current
    }
    const run = async () => {
      do {
        syncAgain.current = false
        try {
          const result = await runCourseSync(context, newOperationId())
          if (!live.current || context.signal.aborted) return
          setSyncError("")
          if (courseSyncChanged(result)) {
            try {
              await context.refreshChild?.()
            } catch {
              /* The calendar poll retries if this refresh fails. */
            }
          }
        } catch (reason) {
          if (live.current && !context.signal.aborted) setSyncError((reason as Error).message)
        }
      } while (syncAgain.current && live.current && !context.signal.aborted)
    }
    const pending = run().finally(() => {
      if (syncing.current === pending) syncing.current = null
    })
    syncing.current = pending
    return pending
  }, [context])
  useEffect(() => {
    if (connected && teachersReady) void syncCourses()
  }, [connected, bindingRevision, teachersReady, syncCourses])
  const unresolvedBooking =
    !!operation &&
    ["prepared", "dispatching", "uncertain", "partially_succeeded", "needs_repair"].includes(
      operation.state,
    )
  const frozen = busy || unresolvedBooking || !!coursePending
  const bootstrapRef = useRef(bootstrap)
  const frozenRef = useRef(frozen)
  const deferredBootstrap = useRef<Bootstrap | null>(null)
  const visibleRefresh = useRef(0)
  bootstrapRef.current = bootstrap
  frozenRef.current = frozen
  const revealBootstrap = useCallback((value: Bootstrap) => {
    const current = bootstrapRef.current
    const disruptive =
      !!current &&
      (value.connection.status !== current.connection.status ||
        value.connection.bindingRevision !== current.connection.bindingRevision)
    if (frozenRef.current && disruptive) {
      deferredBootstrap.current = value
      return
    }
    deferredBootstrap.current = null
    setBootstrapError("")
    setBootstrap(value)
  }, [])
  useEffect(() => {
    if (frozen || !deferredBootstrap.current) return
    const value = deferredBootstrap.current
    deferredBootstrap.current = null
    setBootstrapError("")
    setBootstrap(value)
  }, [frozen])
  useEffect(() => {
    setPageActive(context.isActive())
    return context.onVisibility((next) => {
      setPageActive(next)
      if (!next) return
      const sequence = ++visibleRefresh.current
      void getBootstrap(context)
        .then((value) => {
          if (
            sequence !== visibleRefresh.current ||
            !context.isActive() ||
            !live.current ||
            context.signal.aborted
          )
            return
          revealBootstrap(value)
        })
        .catch(() => {
          /* Keep the page already on screen; the next return retries. */
        })
    })
  }, [context, revealBootstrap])
  const query = useMemo(() => {
    const q = new URLSearchParams()
    if (search) q.set("nickname", search)
    if (filters.date) q.set("date", filters.date)
    if (filters.times.length) q.set("times", filters.times.join(","))
    if (filters.labels.length) q.set("labelIds", filters.labels.join(","))
    if (filters.favoritesOnly) q.set("favoritesOnly", "1")
    return q.toString()
  }, [search, filters.date, filters.times, filters.labels, filters.favoritesOnly])
  const visibleTeachers = useMemo(
    () => (filters.favoritesOnly ? teachers.filter((item) => item.favorite) : teachers),
    [teachers, filters.favoritesOnly],
  )
  const visibleTotal = total === null ? null : total - (teachers.length - visibleTeachers.length)
  const loadTeachers = useCallback(
    async (cursor?: string | null) => {
      const seq = ++listGeneration.current
      if (!cursor) favoriteChanges.current.clear()
      setListLoading(true)
      setError("")
      try {
        const r = await getTeachers(context, new URLSearchParams(query), cursor)
        if (seq !== listGeneration.current || context.signal.aborted || !live.current) return
        // An in-flight page can contain a favorite flag from before the write.
        const items = r.items.map((item) => {
          const favorite = favoriteChanges.current.get(item.id)
          return favorite === undefined || favorite === item.favorite ? item : { ...item, favorite }
        })
        setTeachers((old) =>
          cursor ? Array.from(new Map([...old, ...items].map((t) => [t.id, t])).values()) : items,
        )
        setNextCursor(r.nextCursor)
        setTotal(r.total)
      } catch (e) {
        if (seq === listGeneration.current && !context.signal.aborted && live.current)
          setError((e as Error).message)
      } finally {
        if (seq === listGeneration.current && !context.signal.aborted && live.current) {
          setListLoading(false)
          if (!cursor) setTeacherListRevision(bindingRevision)
        }
      }
    },
    [context, query, bindingRevision],
  )
  const loadMoreTeachers = useCallback(
    () => void loadTeachers(nextCursor),
    [loadTeachers, nextCursor],
  )
  useEffect(() => {
    if (connected) {
      setNextCursor(null)
      void loadTeachers()
    }
    return () => {
      listGeneration.current++
    }
  }, [connected, loadTeachers, refresh, listEpoch])
  useEffect(() => {
    if (!connected || !teachersReady) {
      setOptions(undefined)
      return
    }
    let alive = true
    void request<TeacherFilters>(context, "teacher-filters")
      .then((r) => {
        if (alive) setOptions(r)
      })
      .catch(() => {
        if (alive) setOptions(null)
      })
    return () => {
      alive = false
    }
  }, [context, connected, bindingRevision, teachersReady])
  useEffect(() => {
    let alive = true
    if (!teacher || !connected) return
    setScheduleLoading(true)
    setScheduleError("")
    // Keep the previous grid's geometry while the next teacher loads. The
    // schedule panel masks it and disables interaction until the request ends.
    getSchedule(context, teacher.id, date)
      .then((r) => {
        if (alive && active()) {
          setSchedule(r)
          setTeacher((old) =>
            old?.id === r.teacher.id && old.lessonMinutes == null
              ? { ...old, lessonMinutes: r.lessonMinutes }
              : old,
          )
        }
      })
      .catch((e) => {
        if (alive && active()) setScheduleError(e.message)
      })
      .finally(() => {
        if (alive && active()) setScheduleLoading(false)
      })
    return () => {
      alive = false
    }
  }, [context, teacher?.id, date, connected, bindingRevision, scheduleRefresh])
  // Clearing a search field is immediate; typed searches are applied by Enter/search.
  function changeFilters(value: Filters) {
    setFilters(value)
    if (!value.nickname) setSearch("")
  }
  function applySwitch(next: Switch) {
    setScheduleLoading(true)
    setScheduleError("")
    setTeacher(next.teacher)
    setDate(next.date ?? (filters.date || undefined))
    setSelected([])
    setDraft(null)
    setOperation(null)
    setStep("schedule")
    setExpanded(true)
    submitId.current = null
    draftOperationId.current = null
  }
  function book(next: Teacher, nextDate?: string) {
    if (frozen) {
      setError("请先核对当前操作结果，再切换老师或日期。")
      return
    }
    if (teacher?.id === next.id && (!nextDate || nextDate === schedule?.date)) {
      setExpanded(true)
      return
    }
    if (selected.length || draft) setSwitchTo({ teacher: next, date: nextDate })
    else applySwitch({ teacher: next, date: nextDate })
  }
  function collapse() {
    setExpanded(false)
    requestAnimationFrame(() => {
      root.current
        ?.querySelector<HTMLButtonElement>(`[data-book-teacher="${CSS.escape(teacher?.id ?? "")}"]`)
        ?.focus({ preventScroll: true })
    })
  }
  const contiguous =
    !!schedule &&
    selected.every(
      (start, i) =>
        i === 0 || minutes(start) - minutes(selected[i - 1]) === schedule.slotStepMinutes,
    )
  function dismissSlotWarning() {
    if (selectionBeforeWarning !== null) setSelected(selectionBeforeWarning)
    setSelectionBeforeWarning(null)
  }
  async function applyFavorite(teacherId: string, favorite: boolean) {
    const previousRemoval = favorite ? undefined : teacherList.current?.pendingFavoriteRemoval()
    if (previousRemoval) await previousRemoval
    if (!active() || bootstrapRef.current?.connection.bindingRevision !== bindingRevision) return
    if (!favorite) teacherList.current?.prepareFavoriteRemoval(teacherId)
    favoriteChanges.current.set(teacherId, favorite)
    const update = (item: Teacher) =>
      item.id === teacherId && item.favorite !== favorite ? { ...item, favorite } : item
    setTeachers((old) => old.map(update))
    setTeacher((item) => (item ? update(item) : null))
    setProfile((item) => (item ? update(item) : null))
  }
  const favoriteLock = useRef(false)
  async function favorite(item: Teacher) {
    if (favoriteLock.current) return
    favoriteLock.current = true
    setFavoriteBusy(item.id)
    try {
      const r = await request<{ teacherId: string; favorite: boolean }>(
        context,
        `teachers/${encodeURIComponent(item.id)}/favorite`,
        {
          method: "PUT",
          body: { operationId: newOperationId(), bindingRevision, favorite: !item.favorite },
        },
      )
      await applyFavorite(r.teacherId, r.favorite)
    } catch (e) {
      if (active()) {
        context.notify((e as Error).message)
        void reloadBootstrap()
      }
    } finally {
      favoriteLock.current = false
      if (active()) setFavoriteBusy(null)
    }
  }
  async function next() {
    if (
      !teacher ||
      !schedule ||
      schedule.teacher.id !== teacher.id ||
      scheduleLoading ||
      scheduleError ||
      (date && schedule.date !== date) ||
      writeLock.current
    )
      return
    writeLock.current = true
    setBusy(true)
    setError("")
    draftOperationId.current ??= newOperationId()
    try {
      const r = draft
        ? await request<Draft>(context, `drafts/${draft.id}/slots`, {
            method: "PUT",
            body: {
              operationId: draftOperationId.current,
              bindingRevision,
              expectedRevision: draft.revision,
              slotStarts: selected,
            },
          })
        : await createDraft(context, {
            operationId: draftOperationId.current,
            bindingRevision,
            teacherId: teacher.id,
            date: schedule.date,
            slotStarts: selected,
          })
      if (active()) {
        setDraft(r)
        setStep("confirm")
        submitId.current = null
      }
    } catch (e) {
      if (active()) {
        setError((e as Error).message)
        if (e instanceof PluginApiError && ["DRAFT_EXPIRED", "DRAFT_IN_USE"].includes(e.code)) {
          setDraft(null)
          draftOperationId.current = null
        }
      }
    } finally {
      writeLock.current = false
      if (active()) setBusy(false)
    }
  }
  function acceptOperation(r: Operation) {
    setOperation(r)
    if (r.state === "failed" || r.state === "cancelled") submitId.current = null
    if (r.state === "succeeded") {
      reloadBookingSource(`${context.child.id}:${bindingRevision}`, ["upcoming"])
      setStep("success")
      setRefresh((v) => v + 1)
      void reloadBootstrap()
      void syncCourses()
    } else {
      setError(r.message || "预约结果待核对，请勿重复提交。")
      void reloadBootstrap()
    }
  }
  async function submit() {
    if (!draft?.valid || writeLock.current || unresolvedBooking || coursePending) return
    writeLock.current = true
    setBusy(true)
    setError("")
    submitId.current ??= newOperationId()
    try {
      const r = await request<Operation>(context, "bookings", {
        method: "POST",
        body: {
          operationId: submitId.current,
          bindingRevision,
          draftId: draft.id,
          expectedRevision: draft.revision,
        },
      })
      if (active()) acceptOperation(r)
    } catch (e) {
      if (active()) {
        setError((e as Error).message)
        if (!(e instanceof PluginApiError) || e.operationId)
          setOperation({
            operationId: e instanceof PluginApiError ? e.operationId! : submitId.current!,
            state: "uncertain",
            stageVersion: 0,
            message: "结果待核对",
            result: null,
          })
      }
    } finally {
      writeLock.current = false
      if (active()) setBusy(false)
    }
  }
  async function reconcile() {
    if (!operation || busy) return
    setBusy(true)
    try {
      const r = await request<Operation>(context, `operations/${operation.operationId}`)
      if (active()) acceptOperation(r)
    } catch (e) {
      if (active()) setError((e as Error).message)
    } finally {
      if (active()) setBusy(false)
    }
  }
  useEffect(() => {
    if (
      !operation ||
      !["dispatching", "uncertain", "partially_succeeded"].includes(operation.state)
    )
      return
    let alive = true
    const id = operation.operationId
    const check = async () => {
      try {
        const value = await request<Operation>(context, `operations/${id}`)
        if (alive && active()) acceptOperation(value)
      } catch {
        // Keep the durable pending state; the user can still reconcile manually.
      }
    }
    const timers = [2000, 5000].map((delay) => window.setTimeout(() => void check(), delay))
    return () => {
      alive = false
      timers.forEach(window.clearTimeout)
    }
  }, [context, operation?.operationId, operation?.state])
  async function consumeCourseAction(path: string, body: Record<string, unknown>, change: boolean) {
    if (writeLock.current || coursePending) return
    const operationId = newOperationId()
    writeLock.current = true
    setBusy(true)
    setError("")
    try {
      const r = await request<Operation>(context, path, {
        method: change ? "PUT" : "POST",
        body: { ...body, operationId, bindingRevision },
      })
      if (!active()) return
      if (r.state !== "succeeded") {
        setError(r.message || "操作结果待核对，请勿重复操作。")
        if (r.state !== "failed" && r.state !== "cancelled") setCoursePending(r.operationId)
      } else {
        if (r.result?.draft) {
          setDraft(r.result.draft)
          setCourseStart(null)
        } else if (r.result?.quota) setDraft((d) => (d ? { ...d, quota: r.result!.quota! } : d))
        if (r.result?.resource) setResource(r.result.resource)
        else if (!change) {
          setError(r.message)
          setCoursePending(r.operationId)
        }
      }
    } catch (e) {
      if (active()) {
        setError((e as Error).message)
        if (!(e instanceof PluginApiError) || e.operationId)
          setCoursePending(e instanceof PluginApiError ? e.operationId! : operationId)
      }
    } finally {
      writeLock.current = false
      if (active()) setBusy(false)
    }
  }
  async function changeCourse(course: Courseware) {
    if (!draft || !courseStart) return
    await consumeCourseAction(
      `drafts/${draft.id}/lessons/${encodeURIComponent(courseStart)}/courseware`,
      {
        expectedRevision: draft.revision,
        coursewareId: course.id,
        source: course.source ?? "category",
      },
      true,
    )
  }
  async function previewCourse(start: string) {
    const lesson = draft?.lessons.find((l) => l.start === start)
    if (!draft || !lesson?.courseware) return
    await consumeCourseAction(
      `courseware/${lesson.courseware.id}/preview`,
      { draftId: draft.id, expectedRevision: draft.revision, slotStart: start },
      false,
    )
  }
  async function reconcileCourse() {
    if (!coursePending || busy) return
    setBusy(true)
    try {
      const r = await request<Operation>(context, `operations/${coursePending}`)
      if (!active()) return
      if (["succeeded", "failed", "cancelled"].includes(r.state)) {
        setCoursePending(
          r.state === "succeeded" && !r.result?.resource && !r.result?.draft ? r.operationId : null,
        )
        setError(
          r.state === "succeeded" && (r.result?.resource || r.result?.draft) ? "" : r.message,
        )
        if (r.result?.draft) {
          setDraft(r.result.draft)
          setCourseStart(null)
        }
        if (r.result?.resource) setResource(r.result.resource)
        if (r.result?.quota) setDraft((d) => (d ? { ...d, quota: r.result!.quota! } : d))
      } else setError(r.message || "结果尚未确认，请稍后再核对。")
    } catch (e) {
      if (active()) setError((e as Error).message)
    } finally {
      if (active()) setBusy(false)
    }
  }
  async function checkSavedOperation(pending: Operation) {
    if (busy) return
    setBusy(true)
    try {
      const value = await request<Operation>(context, `operations/${pending.operationId}`)
      if (!active()) return
      if (pending.kind === "adjust-order") {
        context.notify(value.message)
        reloadBookingSource(`${context.child.id}:${bindingRevision}`, ["upcoming"], value.result?.bookingKeys)
        if (value.state === "succeeded") void syncCourses()
      } else if (pending.kind === "favorite" || pending.kind === "change-courseware") {
        if (value.state !== "succeeded") context.notify(value.message)
      } else setError(value.state === "succeeded" ? "" : value.message)
      if (operation?.operationId === pending.operationId) acceptOperation(value)
      if (value.result?.resource) setResource(value.result.resource)
      if (value.state === "succeeded" && ["book", "cancel"].includes(pending.kind ?? "")) {
        reloadBookingSource(
          `${context.child.id}:${bindingRevision}`,
          pending.kind === "cancel" ? ["upcoming", "cancelled"] : ["upcoming"],
        )
        if (pending.kind === "cancel") setCancelledBookingsOpen(true)
        else openCourseCalendar()
        setScheduleRefresh((n) => n + 1)
      }
      if (value.state === "succeeded" && pending.kind === "favorite" && value.result?.teacherId) {
        await applyFavorite(value.result.teacherId, value.result.favorite === true)
      }
      if (
        value.state === "succeeded" &&
        value.kind === "change-courseware" &&
        value.result?.booking &&
        value.result.previousCoursewareId &&
        bootstrapRef.current?.connection.bindingRevision === bindingRevision
      ) {
        updateBookingCourseware(
          `${context.child.id}:${bindingRevision}`,
          value.result.booking,
          value.result.previousCoursewareId,
        )
        void syncCourses()
      }
      await reloadBootstrap()
    } catch (e) {
      if (active()) {
        if (pending.kind === "favorite" || pending.kind === "change-courseware" || pending.kind === "adjust-order")
          context.notify((e as Error).message)
        else setError((e as Error).message)
      }
    } finally {
      if (active()) setBusy(false)
    }
  }
  async function endSavedOperation() {
    if (!endPending || busy) return
    setBusy(true)
    try {
      const value = await request<Operation>(
        context,
        `operations/${endPending.operationId}/acknowledge`,
        {
          method: "POST",
          body: { bindingRevision, confirmedInApp: true },
        },
      )
      if (!active()) return
      if (operation?.operationId === value.operationId) {
        setOperation(null)
        submitId.current = null
        draftOperationId.current = null
        setDraft(null)
        setStep("schedule")
      }
      if (coursePending === value.operationId) {
        setCoursePending(null)
        setDraft(null)
        draftOperationId.current = null
        setStep("schedule")
      }
      if (endPending.kind === "adjust-order") {
        reloadBookingSource(`${context.child.id}:${bindingRevision}`, ["upcoming"], value.result?.bookingKeys)
        void syncCourses()
      }
      setEndPending(null)
      setError("")
      setScheduleRefresh((n) => n + 1)
      await reloadBootstrap()
    } catch (e) {
      if (active()) setError((e as Error).message)
    } finally {
      if (active()) setBusy(false)
    }
  }
  function accountChanged(connection: Connection) {
    clearBookingSource()
    setView("teachers")
    setCalendarVisited(false)
    setAutoBookingVisited(false)
    setBootstrap((old) => (old ? { ...old, connection } : old))
    setError("")
    setAccountOpen(false)
    setCancelledBookingsOpen(false)
    listGeneration.current++
    setTeacherListRevision(null)
    setListEpoch((value) => value + 1)
    setTeachers([])
    setTeacher(null)
    setSchedule(null)
    setSelected([])
    setDraft(null)
    setOperation(null)
    setExpanded(false)
    void reloadBootstrap({ includeDetails: false })
  }
  function changeView(value: string) {
    setView(value)
    if (value === "calendar") setCalendarVisited(true)
    if (value === "auto-booking") setAutoBookingVisited(true)
  }
  function openCourseCalendar() {
    changeView("calendar")
    calendarTab.current?.focus({ preventScroll: true })
  }
  function scheduleChanged() {
    void reloadBootstrap()
    void syncCourses()
  }
  return (
    <PageActiveContext.Provider value={pageActive}>
      <Tabs asChild value={view} onValueChange={changeView}>
        <Card className="mison-booking gap-0 py-0" data-viewport-contained ref={root}>
          {(!bootstrap && !bootstrapError) || (connected && !teachersReady) ? (
            <StartupSkeleton />
          ) : (
            <>
              {connected ? (
                <CardHeader className="mison-header">
                  <TabsList aria-label="美森约课功能" className="mison-page-tabs">
                    <TabsTrigger value="teachers">教师与约课</TabsTrigger>
                    <TabsTrigger value="calendar" ref={calendarTab}>
                      课程日历
                    </TabsTrigger>
                    <TabsTrigger value="auto-booking">自动约课</TabsTrigger>
                  </TabsList>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="账号设置"
                    title="账号设置"
                    onClick={() => setAccountOpen(true)}
                    disabled={!bootstrap || frozen}
                  >
                    <Settings />
                  </Button>
                </CardHeader>
              ) : null}
              {connected ? <Separator /> : null}
              {bootstrapError ? (
                <Notice error>
                  {bootstrapError}
                  <Button
                    variant="outline"
                    onClick={() => void reloadBootstrap({ includeDetails: !!bootstrap })}
                  >
                    <RefreshCw />
                    重试连接
                  </Button>
                </Notice>
              ) : null}
              {syncError ? <Notice error>{syncError}</Notice> : null}
              {connected ? (
                <>
                  {bootstrap.readError ? <Notice error>{bootstrap.readError}</Notice> : null}
                  {bootstrap.unresolvedOperations?.map((item) => (
                    <Notice key={item.operationId}>
                      {item.kind === "book"
                        ? "上次预约"
                        : item.kind === "cancel"
                          ? "上次取消"
                          : item.kind === "adjust-order"
                            ? "上次课程排序"
                            : "上次课件操作"}
                      结果待核对，请勿重复操作。
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => void checkSavedOperation(item)}
                      >
                        核对上次操作
                      </Button>
                      <Button variant="ghost" disabled={busy} onClick={() => setEndPending(item)}>
                        结束核对
                      </Button>
                    </Notice>
                  ))}
                  <TabsContent
                    value="teachers"
                    forceMount
                    hidden={view !== "teachers"}
                    className="mison-teachers-view"
                  >
                    <TeacherFilterBar
                      value={filters}
                      onChange={changeFilters}
                      options={options}
                      onSearch={() => {
                        setSearch(filters.nickname.trim())
                        setRefresh((v) => v + 1)
                      }}
                      onReset={() => {
                        setFilters({ ...emptyFilters, favoritesOnly: filters.favoritesOnly })
                        setSearch("")
                      }}
                    />
                    <Separator />
                    {error ? (
                      <Notice error>
                        {error}
                        {coursePending ? (
                          <Button
                            variant="outline"
                            disabled={busy}
                            onClick={() => void reconcileCourse()}
                          >
                            核对课件操作
                          </Button>
                        ) : null}
                      </Notice>
                    ) : null}
                    <CardContent className={`mison-workspace p-0${expanded ? " is-expanded" : ""}`}>
                      <TeacherList
                        ref={teacherList}
                        teachers={visibleTeachers}
                        selectedId={teacher?.id ?? null}
                        expanded={expanded}
                        total={visibleTotal}
                        loading={listLoading}
                        nextCursor={nextCursor}
                        paginationKey={`${bindingRevision}:${listEpoch}:${query}:${refresh}`}
                        onMore={loadMoreTeachers}
                        onBook={book}
                        onProfile={setProfile}
                        onFavorite={(t) => void favorite(t)}
                        favoriteBusy={favoriteBusy}
                        animateFavorites={
                          filters.favoritesOnly && view === "teachers" && pageActive
                        }
                      />
                      {expanded ? (
                        <Separator orientation="vertical" className="mison-workspace-divider" />
                      ) : null}
                      {expanded && teacher ? (
                        <SchedulePanel
                          teacher={teacher}
                          schedule={schedule}
                          selected={selected}
                          step={step}
                          draft={draft}
                          loading={scheduleLoading}
                          requestedDate={date}
                          slotTimes={options?.timeSlots ?? []}
                          loadError={scheduleError}
                          onRetry={() => setScheduleRefresh((n) => n + 1)}
                          busy={busy}
                          blocked={frozen}
                          contiguous={contiguous}
                          limit={bootstrap.bookingLimits.maxContiguousLessons}
                          operation={operation}
                          onSlot={(start) => {
                            if (
                              frozen ||
                              scheduleLoading ||
                              scheduleError ||
                              selectionBeforeWarning !== null
                            )
                              return
                            const nextSelected = selected.includes(start)
                              ? selected.filter((value) => value !== start)
                              : [...selected, start].sort()
                            const nextContiguous = nextSelected.every(
                              (value, index) =>
                                index === 0 ||
                                minutes(value) - minutes(nextSelected[index - 1]) ===
                                  schedule?.slotStepMinutes,
                            )
                            if (!nextContiguous) setSelectionBeforeWarning(selected)
                            setSelected(nextSelected)
                            draftOperationId.current = null
                            submitId.current = null
                          }}
                          onDate={(value) => book(teacher, value)}
                          onClear={() => {
                            if (frozen) return
                            setSelected([])
                            setDraft(null)
                            draftOperationId.current = null
                          }}
                          onNext={() => void next()}
                          onBack={() => setStep("schedule")}
                          onSubmit={() => void submit()}
                          onCollapse={collapse}
                          onProfile={() => setProfile(teacher)}
                          onChange={(start) => {
                            if (!coursePending) setCourseStart(start)
                          }}
                          onPreview={(start) => void previewCourse(start)}
                          onContinue={() => {
                            setError("")
                            setScheduleRefresh((v) => v + 1)
                            setSelected([])
                            setDraft(null)
                            setOperation(null)
                            setStep("schedule")
                            submitId.current = null
                            draftOperationId.current = null
                            setDate(schedule?.date)
                          }}
                          onOpenCalendar={openCourseCalendar}
                          onReconcile={() => void reconcile()}
                        />
                      ) : null}
                    </CardContent>
                  </TabsContent>
                  <TabsContent
                    value="calendar"
                    forceMount
                    hidden={view !== "calendar"}
                    className="mison-calendar-tab"
                  >
                    {calendarVisited ? (
                      <CourseCalendar
                        key={bindingRevision}
                        context={context}
                        bindingRevision={bindingRevision}
                        serverDate={bootstrap.serverDate}
                        active={view === "calendar"}
                        orderAvailable={bootstrap.features.adjustOrder?.mode === "native"}
                        onCancelledBookings={() => setCancelledBookingsOpen(true)}
                        onScheduleChanged={scheduleChanged}
                        onOperationUnresolved={reloadBootstrap}
                      />
                    ) : null}
                  </TabsContent>
                  <TabsContent
                    value="auto-booking"
                    forceMount
                    hidden={view !== "auto-booking"}
                    className="mison-auto-tab"
                  >
                    {autoBookingVisited ? (
                      <AutoBooking
                        key={`${context.child.id}:${bindingRevision}`}
                        context={context}
                        bindingRevision={bindingRevision}
                        serverDate={bootstrap.serverDate}
                        active={view === "auto-booking"}
                      />
                    ) : null}
                  </TabsContent>
                </>
              ) : bootstrap ? (
                <section className="mison-login" aria-labelledby="mison-login-title">
                  <div className="mison-login-panel">
                    <h2 id="mison-login-title">请登录美森网课账号</h2>
                    {bootstrap.connection.status === "reconnect_required" ? (
                      <p className="mison-caption">登录已过期，请重新登录。</p>
                    ) : null}
                    <LoginForm
                      context={context}
                      connection={bootstrap.connection}
                      onSuccess={accountChanged}
                    />
                  </div>
                </section>
              ) : (
                <Empty title="暂时无法连接美森约课" />
              )}
            </>
          )}
          {profile ? (
            <ProfileDrawer
              context={context}
              teacher={profile}
              onClose={() => setProfile(null)}
              onBook={() => {
                book(profile)
                setProfile(null)
              }}
              onFavorite={() => void favorite(profile)}
              favoriteBusy={favoriteBusy !== null}
            />
          ) : null}
          {cancelledBookingsOpen && bootstrap ? (
            <CancelledBookingsDrawer
              context={context}
              bindingRevision={bindingRevision}
              onClose={() => setCancelledBookingsOpen(false)}
            />
          ) : null}
          {accountOpen && bootstrap ? (
            <AccountDialog
              context={context}
              connection={bootstrap.connection}
              onClose={() => setAccountOpen(false)}
              onChanged={accountChanged}
            />
          ) : null}
          {courseStart && draft ? (
            <CoursewarePicker
              context={context}
              draft={draft}
              start={courseStart}
              busy={busy}
              externalError={error}
              pending={!!coursePending}
              onReconcile={() => void reconcileCourse()}
              onClose={() => setCourseStart(null)}
              onUse={(course) => void changeCourse(course)}
            />
          ) : null}
          {endPending ? (
            <Overlay
              confirm
              title="结束操作核对"
              busy={busy}
              onClose={() => setEndPending(null)}
              footer={
                <>
                  <Button variant="outline" disabled={busy} onClick={() => setEndPending(null)}>
                    继续核对
                  </Button>
                  <Button disabled={busy} onClick={() => void endSavedOperation()}>
                    已在美森App核实，结束核对
                  </Button>
                </>
              }
            >
              <p>
                {endPending.kind === "change-courseware" || endPending.kind === "adjust-order"
                  ? "请先在美森 App 确认课件的实际状态。结束核对仅关闭本次跟踪。"
                  : "请先在美森App确认课程和预览次数的实际状态。结束核对只关闭本次跟踪，不会取消课程、退还次数或重发请求。"}
              </p>
            </Overlay>
          ) : null}
          {resource ? (
            <ResourceViewer resource={resource} onClose={() => setResource(null)} />
          ) : null}
          {selectionBeforeWarning !== null ? (
            <Overlay
              confirm
              title="时段选择提示"
              onClose={dismissSlotWarning}
              footer={<Button onClick={dismissSlotWarning}>确定</Button>}
            >
              <p>不能选择不连续的时段，请调整。</p>
            </Overlay>
          ) : null}
          {switchTo ? (
            <Overlay
              confirm
              title="切换预约对象"
              onClose={() => setSwitchTo(null)}
              footer={
                <>
                  <Button variant="outline" onClick={() => setSwitchTo(null)}>
                    保留当前选择
                  </Button>
                  <Button
                    onClick={() => {
                      applySwitch(switchTo)
                      setSwitchTo(null)
                    }}
                  >
                    清空并切换
                  </Button>
                </>
              }
            >
              <p>切换老师或日期后，将清空本次已选时段与课件。</p>
            </Overlay>
          ) : null}
        </Card>
      </Tabs>
    </PageActiveContext.Provider>
  )
}
