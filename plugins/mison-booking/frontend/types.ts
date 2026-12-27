export type PluginContext = {
  child: { id: string; name: string }
  releaseId: string
  signal: AbortSignal
  /** Host-owned overlay. Dialogs, drawers and popovers must render here, never on document.body. */
  overlay: HTMLElement
  /** False while this page stays mounted behind a core view. Leaving does not abort `signal`. */
  isActive(): boolean
  /** Fired when the user leaves or returns. Do not close drafts or dialogs on leave. */
  onVisibility(listener: (active: boolean) => void): () => void
  api<T>(
    path: string,
    options?: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown },
  ): Promise<T>
  notify(message: string): void
  navigateCore(view: "calendar" | "store" | "settings"): void
  refreshChild?(): Promise<void> | void
}

export type Connection = {
  status: "unbound" | "connected" | "reconnect_required" | "unavailable"
  bindingRevision: number
  maskedAccount: string | null
  contract: null | { id: string; name: string; courseName: string }
  canManageConnection: boolean
  lastCheckedAt: string | null
}

export type Teacher = {
  id: string
  name: string
  intro: string
  avatarUrl: string | null
  labels: { id: string; name: string }[]
  favorite: boolean
  favoriteAvailable?: boolean
  recommended: boolean
  nextAvailable: null | { date: string; time: string }
  lessonMinutes: number | null
}

export type TeacherQuery = {
  queryId: string
  items: Teacher[]
  nextCursor: string | null
  complete: boolean
  total: number | null
  fetchedAt: string
}

export type TeacherSchedule = {
  teacher: Teacher
  date: string
  baseDate: string
  days: { date: string; available: boolean }[]
  lessonMinutes: number
  slotStepMinutes: number
  slots: {
    start: string
    end: string
    state: "available" | "mine" | "occupied" | "unscheduled"
    reason: string | null
  }[]
}

export type Courseware = {
  source?: "category" | "unlearned"
  id: string
  title: string
  categoryName: string
  learned: boolean | null
  active: boolean
  selectedElsewhere: boolean
  previewAvailable: boolean
}

export type Draft = {
  id: string
  revision: number
  teacher: Pick<Teacher, "id" | "name" | "avatarUrl">
  date: string
  lastLearned: null | { id: string; title: string; categoryName: string }
  lessons: {
    start: string
    end: string
    courseware: Courseware | null
    origin: "recommended" | "manual" | "unlearned"
  }[]
  quota: null | { remaining: number; total: number }
  valid: boolean
  issues: { code: string; slotStart?: string; message: string }[]
  expiresAt: string | null
}

export type Booking = {
  key: string
  cid: string | null
  teacher: { id: string | null; name: string; avatarUrl: string | null }
  courseware: { id: string; title: string; categoryName: string } | null
  status: "upcoming" | "completed" | "cancelled"
  startsAt: string | null
  timeLabel: string
  lessonCount?: number
  lessonTimes?: string[]
  snapshotVersion: string
  actions: Record<string, { allowed: boolean; mode: string; reason: string | null }>
}

export type BookingQuery = {
  queryId: string
  state: "building" | "ready"
  items: Booking[]
  nextCursor: string | null
  total: number | null
  sourceComplete: boolean
}

export type Bootstrap = {
  unresolvedOperations?: Operation[]
  connection: Connection
  serverDate: string
  upcomingCount: number | null
  readError?: string | null
  bookingLimits: { maxContiguousLessons: number | null }
  features: Record<string, { mode: string; reason: string | null }>
}

export type TeacherFilters = {
  labelGroups: { id: string; name: string; labels: { id: string; name: string }[] }[]
  timeSlots: string[]
}
export type Resource = {
  id: string
  title: string
  action: "inline" | "download" | "external" | "instructions" | "unavailable"
  url: string | null
  mimeType: string | null
  instructions: string | null
  reason: string | null
}
export type TeacherProfile = Teacher & { introVideo: Resource | null }
export type Category = { id: string; name: string; children: Category[] }
export type Operation = {
  operationId: string
  kind?: "book" | "preview" | "cancel" | "change-draft" | "change-courseware" | "favorite" | "adjust-order"
  state:
    | "prepared"
    | "dispatching"
    | "succeeded"
    | "failed"
    | "uncertain"
    | "partially_succeeded"
    | "needs_repair"
    | "cancelled"
  message: string
  stageVersion: number
  canReconcile?: boolean
  canRepair?: boolean
  result: null | {
    teacherId?: string
    favorite?: boolean
    draft?: Draft
    booking?: Booking
    previousCoursewareId?: string
    resource?: Resource
    quota?: Draft["quota"]
    bookingKeys?: string[]
    pendingRecordSync?: boolean
    lessons?: { start: string; coursewareTitle: string; state: string }[]
  }
}
export type PendingConnection = {
  pendingConnectionId: string
  state: "discovering" | "choose-contract"
  candidates: {
    key: string
    name: string
    courseName: string
    eligible: boolean
    reason: string | null
  }[]
}

export type AutoBookingWeekday = "1" | "2" | "3" | "4" | "5" | "6" | "7"
export type AutoBookingTeacher = Pick<Teacher, "id" | "name" | "avatarUrl">
export type AutoBookingConfig = {
  revision: number
  bindingRevision: number
  canManage: boolean
  teachers: AutoBookingTeacher[]
  dates: string[]
  weekdaySlots: Record<AutoBookingWeekday, string[]>
  minNoticeHours: number
  dailyLessons: number
  weeklyLessons: number
  rebookCancelled: boolean
  checkInterval: { minMinutes: number; maxMinutes: number }
  notifications: { enabled: boolean; barkKeys: string[]; barkKeyNames?: string[]; events: Array<"booked"> }
  /** Persisted quiet interval, the complement of the visible checking window. Disabled means all day. */
  sleep: { enabled: boolean; start: string; end: string }
}
export type AutoBookingSaveRequest = Omit<AutoBookingConfig, "revision" | "canManage"> & {
  operationId: string
  expectedRevision: number
}
export type AutoBookingDecision = {
  kind: string
  message: string
  date?: string
  teacherName?: string
  time?: string
}
export type AutoBookingEvent = {
  id: string
  at: string
  kind: string
  message: string
  status?: string
  runId?: string
  date?: string
  teacherName?: string
  time?: string
  details?: AutoBookingDecision[]
}
export type AutoBookingStatus = {
  state: "running" | "stopped" | "sleeping"
  phase: string
  message: string
  enabled: boolean
  checks: number
  totalBooked: number
  completedLessons: number
  nextCheckAt: string | null
  lastCheckAt: string | null
  fulfilledDates: string[]
  targetDates: string[]
  latestEvent: AutoBookingEvent | null
  snapshot: {
    id: string
    checkedAt: string
    configRevision: number
    teachers: Array<AutoBookingTeacher & { baseDate: string; days: number }>
  } | null
  canManage: boolean
}
export type AutoBookingSnapshotDay = {
  date: string
  state: "ready" | "unopened"
  slots: { start: string; end: string; state: "available" | "mine" | "occupied" | "unscheduled" }[]
}
export type AutoBookingSnapshot = {
  snapshotId: string
  checkedAt: string
  configRevision: number
  teacher: AutoBookingTeacher & {
    baseDate: string
    days: AutoBookingSnapshotDay[]
    bookingUnavailable?: boolean
    queryFailed?: boolean
  }
}
export type AutoBookingLogs = { items: AutoBookingEvent[]; nextCursor: string | null }
