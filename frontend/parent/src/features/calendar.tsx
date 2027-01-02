import "./calendar.css"
import { TaskTitle } from "./task-title"
import {
  useCalendarQuickEdit,
  QuickEditShelf,
  QuickEditTask,
  QuickEditFooter,
} from "./calendar-quick-edit"
import type { CalendarQuickEdit } from "./calendar-quick-edit"
import { draftOccurrences } from "../domain/calendar-draft"
import { createHolidayCalendar } from "../domain/calendar-holidays"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  ChevronLeft,
  ChevronRight,
  Plus,
  Printer,
  Circle,
  CircleCheck,
  LoaderCircle,
  ArrowUp,
  ArrowDown,
  Pencil,
} from "lucide-react"
import { Checkbox } from "@shared/components/ui/checkbox"
import { Switch } from "@shared/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@shared/components/ui/toggle-group"
import { Textarea } from "@shared/components/ui/textarea"
import {
  Button,
  Input,
  DatePicker,
  TimePicker,
  NumberPicker,
  MonthDayPicker,
  Choice,
  Field,
  Modal,
  Confirm,
  ErrorText,
  SaveResolution,
  useAsync,
} from "./ui"
import { useToast } from "@shared/components/ui/toast"
import { runtime } from "../lib/runtime"
import {
  addDays,
  dateStr,
  fmtDate,
  fmtFull,
  isDone,
  isSyncedCourse,
  layoutWeekEvents,
  minutes,
  monthStart,
  occurrences,
  parseDate,
  rangeDates,
  revisionForDate,
  shiftMonth,
  startWeek,
  timeAt,
  today,
} from "../domain/calendar"
import type { BusinessData, Child, Occurrence, Task } from "../domain/types"

type HolidayCalendar = ReturnType<typeof createHolidayCalendar>
const holidayLabels = {
  holiday: { mark: "假", description: "法定假日" },
  break: { mark: "休", description: "连休" },
  makeup: { mark: "班", description: "补班" },
}

function calendarDay(date: string, holidays: HolidayCalendar) {
  const { national } = holidays(date)
  const detail = national ? national.name + holidayLabels[national.kind].description : undefined
  const weekday = parseDate(date).getDay()
  return {
    date,
    weekday,
    weekend: (weekday === 0 || weekday === 6) && national?.kind !== "makeup",
    detail,
    label: detail ? `${fmtFull(date)}，${detail}` : fmtFull(date),
    badge: national && (
      <span className="calendar-day-badge" data-kind={national.kind} aria-hidden="true">
        {holidayLabels[national.kind].mark}
      </span>
    ),
  }
}

type MonthPosition = { date: string; offset: number }
type CalendarPreferences = {
  mode: string
  cursor: string
  monthPosition?: MonthPosition
  weekPosition?: { first: string; top: number; left: number }
}
type Options = { date?: string; startTime?: string; endTime?: string; occurrence?: Occurrence }
export function CalendarPage({
  data,
  child,
  openTask,
  openPrint,
  prefs,
}: {
  prefs: CalendarPreferences
  data: BusinessData
  child: Child
  openTask: (o: Options) => void
  openPrint: (trigger: HTMLButtonElement) => void
}) {
  const [mode, setMode] = useState(prefs.mode),
    [cursor, setCursor] = useState(prefs.cursor),
    [navigation, setNavigation] = useState(0),
    [visibleMonth, setVisibleMonth] = useState(prefs.cursor.slice(0, 7)),
    [completionError, setCompletionError] = useState("")
  const [undoOccurrence, setUndoOccurrence] = useState<Occurrence | null>(null)
  const holidays = useMemo(() => createHolidayCalendar(child.id), [child.id])
  const quickEdit = useCalendarQuickEdit(data)
  const [quickPreset, setQuickPreset] = useState(false)
  const weekRef = useRef<HTMLDivElement>(null),
    visibleDate = useRef(prefs.cursor),
    weekNavigation = useRef(navigation),
    mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    prefs.mode = mode
    prefs.cursor = cursor
    visibleDate.current = cursor
  }, [mode, cursor])
  const first = mode === "month" ? startWeek(monthStart(cursor)) : startWeek(cursor),
    end =
      mode === "month"
        ? addDays(startWeek(addDays(shiftMonth(cursor, 1) + "-01", -1)), 6)
        : addDays(first, 6),
    items = useMemo(() => occurrences(data, first, end), [data, first, end])
  const weekDays =
    mode === "week" ? rangeDates(first, end).map((d) => calendarDay(d, holidays)) : []
  useEffect(() => {
    if (mode === "week" && weekRef.current) {
      const saved = prefs.weekPosition
      const focusDate = today() >= first && today() <= end ? today() : cursor
      const relevant = items.filter((o) => o.date === focusDate)
      const earliest = (relevant.length ? relevant : items).reduce(
        (n, o) => Math.min(n, minutes(o.startTime)),
        Infinity,
      )
      weekRef.current.scrollTop =
        saved?.first === first && weekNavigation.current === navigation
          ? saved.top
          : Number.isFinite(earliest)
            ? Math.max(0, earliest - 30)
            : 540
      weekRef.current.scrollLeft = saved?.first === first ? saved.left : 0
      weekNavigation.current = navigation
    }
  }, [mode, cursor, navigation])
  const category = (id: string) =>
    data.categories.find((c) => c.id === id) || { color: "#68716c", name: "已停用类型" }
  const move = (n: number) => {
    prefs.monthPosition = undefined
    setCursor(mode === "month" ? shiftMonth(visibleMonth, n) + "-01" : addDays(cursor, n * 7))
    setNavigation((v) => v + 1)
  }
  const snapshot = runtime.getSnapshot(),
    busy = snapshot.busy,
    pendingOccurrences = new Set(snapshot.completionPending)
  const wasUnconfirmed = useRef(snapshot.unconfirmed)
  useEffect(() => {
    if (wasUnconfirmed.current && !snapshot.unconfirmed) setCompletionError("")
    wasUnconfirmed.current = snapshot.unconfirmed
  }, [snapshot.unconfirmed])
  const { toast } = useToast()
  const rejectSyncedCourse = () =>
    toast({
      title: "美森课程由约课插件同步，不能手动修改、删除或完成。",
      variant: "destructive",
    })
  const toggleCompletion = (o: Occurrence) => {
    if (child.archived) return
    if (isSyncedCourse(o)) {
      rejectSyncedCourse()
      return
    }
    setCompletionError("")
    if (isDone(data, o)) {
      setUndoOccurrence(o)
      return
    }
    void runtime.setCompletion(o, true).catch((error) => {
      if (error.kind === "stale") return
      if (mounted.current) setCompletionError(error.message)
      else runtime.patch({ message: `${o.title}：${error.message}` })
    })
  }
  const editTask = (o: Occurrence) => {
    if (!busy) openTask({ occurrence: o })
  }
  return (
    <section
      className="calendar-panel"
      data-viewport-contained
      data-calendar-mode={mode}
      data-quick-edit={quickEdit.active || undefined}
    >
      <div className="calendar-toolbar">
        <h1 id="calendarTitle">
          {mode === "month"
            ? `${visibleMonth.slice(0, 4)}年${Number(visibleMonth.slice(5, 7))}月`
            : `${fmtDate(first)} — ${fmtDate(end)}`}
        </h1>
        <div className="calendar-navigation">
          <Button
            id="prevPeriod"
            variant="outline"
            size="icon"
            aria-label="上一期"
            onClick={() => move(-1)}
          >
            <ChevronLeft />
          </Button>
          <Button
            id="todayBtn"
            variant="outline"
            onClick={() => {
              prefs.monthPosition = undefined
              setCursor(today())
              setNavigation((v) => v + 1)
            }}
          >
            今天
          </Button>
          <Button
            id="nextPeriod"
            variant="outline"
            size="icon"
            aria-label="下一期"
            onClick={() => move(1)}
          >
            <ChevronRight />
          </Button>
        </div>
        <ToggleGroup
          type="single"
          value={mode}
          onValueChange={(value) => {
            if (value) {
              if (quickEdit.active && value !== "month") {
                runtime.patch({ message: "请先保存或取消快捷编辑，再切换周视图。" })
                return
              }
              if (value === "week") setCursor(visibleDate.current)
              else setVisibleMonth(cursor.slice(0, 7))
              setMode(value)
            }
          }}
          aria-label="日历视图"
        >
          <ToggleGroupItem value="month" data-mode="month">
            月
          </ToggleGroupItem>
          <ToggleGroupItem value="week" data-mode="week">
            周
          </ToggleGroupItem>
        </ToggleGroup>
        <div className="calendar-toolbar-actions">
          {mode === "month" && !child.archived && (
            <Button
              id="quickEditBtn"
              variant="default"
              className={quickEdit.active ? "quick-edit-active-button" : undefined}
              aria-pressed={quickEdit.active}
              disabled={quickEdit.active || busy || snapshot.unconfirmed}
              onClick={quickEdit.begin}
            >
              <Pencil />
              {quickEdit.active ? "快捷编辑中" : "快捷编辑"}
            </Button>
          )}
          {!child.archived && (
            <Button
              id="newTaskBtn"
              variant="outline"
              disabled={quickEdit.active}
              onClick={(event) => {
                // Safari touch clicks do not focus buttons automatically. Keep
                // the actual opener available when the editor restores focus.
                event.currentTarget.focus({ preventScroll: true })
                openTask({ date: today() })
              }}
            >
              <Plus />
              新建任务
            </Button>
          )}
          <Button
            id="printBtn"
            variant="outline"
            disabled={quickEdit.active}
            onClick={(event) => openPrint(event.currentTarget)}
          >
            <Printer />
            打印
          </Button>
        </div>
      </div>
      {child.archived && <p className="notice">孩子已归档，当前仅可查看。</p>}
      <ErrorText message={completionError} />
      {quickEdit.active && (
        <QuickEditShelf edit={quickEdit} onAddPreset={() => setQuickPreset(true)} />
      )}
      {mode === "month" ? (
        <MonthCalendar
          data={data}
          holidays={holidays}
          target={cursor}
          navigation={navigation}
          openTask={openTask}
          onToggle={toggleCompletion}
          onEdit={editTask}
          readOnly={child.archived}
          busy={busy}
          pendingOccurrences={pendingOccurrences}
          savedPosition={prefs.monthPosition}
          onPosition={(position) => {
            prefs.monthPosition = position
          }}
          quickEdit={quickEdit}
          onMonth={(month, date) => {
            setVisibleMonth(month)
            visibleDate.current = date
            prefs.cursor = date
          }}
        />
      ) : (
        <div
          id="weekCalendar"
          ref={weekRef}
          className="week-wrap"
          onScroll={(event) => {
            prefs.weekPosition = {
              first,
              top: event.currentTarget.scrollTop,
              left: event.currentTarget.scrollLeft,
            }
          }}
        >
          <div className="week-board">
            <div className="week-head" />
            {weekDays.map(({ date: d, label, detail, weekday, badge }) => (
              <Button
                key={d}
                variant="ghost"
                className={`week-head week-day-entry ${d === today() ? "today" : ""}`}
                data-week-day={d}
                title={detail}
                aria-label={`${label}，新建任务`}
                disabled={child.archived}
                onClick={() => {
                  if (!busy) openTask({ date: d })
                }}
              >
                <strong>{fmtDate(d)}</strong>
                <small>
                  周{"日一二三四五六"[weekday]}
                  {badge}
                </small>
              </Button>
            ))}
            <div className="time-axis">
              {Array.from({ length: 25 }, (_, hr) => (
                <span key={hr} style={{ top: hr * 60 }}>
                  {String(hr).padStart(2, "0")}:00
                </span>
              ))}
            </div>
            {weekDays.map(({ date: d, label }) => (
              <div key={d} className="week-col">
                <Button
                  className="week-create"
                  variant="ghost"
                  aria-label={`${label}时间轴，新建任务`}
                  disabled={child.archived}
                  onClick={(e) => {
                    if (busy) return
                    const y = e.clientY - e.currentTarget.getBoundingClientRect().top,
                      min = Math.max(0, Math.min(1410, Math.round(y / 30) * 30))
                    openTask({
                      date: d,
                      startTime: e.detail ? timeAt(min) : "17:00",
                      endTime: e.detail ? timeAt(Math.min(1439, min + 30)) : "17:30",
                    })
                  }}
                />
                {layoutWeekEvents(items.filter((o) => o.date === d)).map((layout) => {
                  const o = layout.event
                  return (
                    <div
                      key={o.occurrenceKey}
                      className={`week-event ${layout.end - layout.start < 24 ? "short-event" : ""} ${isDone(data, o) ? "done" : ""}`}
                      data-occ={o.occurrenceKey}
                      aria-busy={pendingOccurrences.has(o.occurrenceKey) || undefined}
                      style={
                        {
                          top: layout.start,
                          height: layout.end - layout.start,
                          left: Math.min(layout.depth, 3) * 9 + 3,
                          zIndex: layout.depth + 2,
                          "--task-color": category(o.categoryId).color,
                        } as React.CSSProperties
                      }
                    >
                      <CalendarTaskActions
                        occurrence={o}
                        completed={isDone(data, o)}
                        readOnly={child.archived}
                        busy={pendingOccurrences.has(o.occurrenceKey)}
                        onToggle={toggleCompletion}
                        onEdit={editTask}
                        week
                        showTime={layout.end - layout.start >= 46}
                      />
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      )}
      {quickEdit.active && <QuickEditFooter edit={quickEdit} />}
      {quickEdit.active && quickEdit.editingOccurrence && (
        <TaskEditor
          key={quickEdit.editingOccurrence.occurrenceKey}
          data={quickEdit.baseData}
          child={child}
          occurrence={quickEdit.editingOccurrence}
          onClose={quickEdit.closeEditor}
          onCreatePreset={() => setQuickPreset(true)}
          onDraftSave={quickEdit.saveTask}
          onDraftDelete={quickEdit.deleteEditingTask}
          getOccurrences={quickEdit.occurrencesForDate}
        />
      )}
      {quickEdit.active && quickPreset && (
        <PresetEditor
          data={quickEdit.baseData}
          expectedRevision={quickEdit.revision}
          quickEdit
          onSaved={quickEdit.presetSaved}
          onClose={() => setQuickPreset(false)}
        />
      )}
      {undoOccurrence && (
        <Confirm
          id="undoTaskCompletionDialog"
          title="撤销完成任务？"
          description={`${fmtFull(undoOccurrence.date)} ${undoOccurrence.startTime}「${undoOccurrence.title}」将恢复为未完成，并撤回完成时获得的 ${undoOccurrence.points} 积分。`}
          label="确认撤销"
          onClose={() => setUndoOccurrence(null)}
          work={() => runtime.setCompletion(undoOccurrence, false)}
        >
          {snapshot.unconfirmed && <SaveResolution />}
        </Confirm>
      )}
    </section>
  )
}
function CalendarTaskActions({
  occurrence: o,
  completed,
  readOnly,
  busy,
  onToggle,
  onEdit,
  week = false,
  showTime = false,
}: {
  occurrence: Occurrence
  completed: boolean
  readOnly: boolean
  busy: boolean
  onToggle: (o: Occurrence) => void
  onEdit: (o: Occurrence) => void
  week?: boolean
  showTime?: boolean
}) {
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="calendar-task-toggle"
        data-task-complete={o.occurrenceKey}
        aria-label={`${completed ? "取消完成任务" : "完成任务"}：${o.title}，${fmtFull(o.date)} ${o.startTime}`}
        aria-pressed={completed}
        aria-busy={busy || undefined}
        disabled={readOnly || busy}
        onClick={() => onToggle(o)}
      >
        {busy ? (
          <LoaderCircle aria-hidden className="animate-spin" />
        ) : completed ? (
          <CircleCheck aria-hidden />
        ) : (
          <Circle aria-hidden />
        )}
      </Button>
      <Button
        type="button"
        variant="ghost"
        className="calendar-task-edit"
        data-task-edit={o.occurrenceKey}
        aria-label={`${readOnly || completed ? "查看任务" : "编辑任务"}：${o.title}，${o.startTime}至${o.endTime}`}
        title={`${o.startTime}–${o.endTime} ${o.title}`}
        disabled={busy}
        onClick={() => onEdit(o)}
      >
        {week ? (
          <>
            <strong className="calendar-task-title">{o.title}</strong>
            {showTime && (
              <small>
                {o.startTime}–{o.endTime}
              </small>
            )}
          </>
        ) : (
          <span>
            {o.startTime} <span className="calendar-task-title">{o.title}</span>
          </span>
        )}
      </Button>
    </>
  )
}

function initialTask(data: BusinessData, options: Options): Task {
  const o = options.occurrence,
    s = o && data.series.find((s) => s.id === o.seriesId)
  return {
    title: o?.title || "",
    note: o?.note || "",
    startDate: o?.date || options.date || today(),
    startTime: o?.startTime || options.startTime || "17:00",
    endTime: o?.endTime || options.endTime || "17:30",
    categoryId: o?.categoryId || data.categories.find((c) => c.active)?.id || "",
    points: o?.points ?? 0,
    recurrence: s ? revisionForDate(s, o!.originalDate).recurrence : null,
  }
}
export function TaskEditor({
  data,
  child,
  onClose,
  onCreatePreset,
  onDraftSave,
  onDraftDelete,
  getOccurrences,
  ...options
}: {
  data: BusinessData
  child: Child
  onClose: () => void
  onCreatePreset: () => void
  onDraftSave?: (task: Task) => void
  onDraftDelete?: () => void
  getOccurrences?: (date: string) => Occurrence[]
} & Options) {
  const [task, setTask] = useState<Task>(() => ({
      ...initialTask(data, options),
      ...(onDraftSave ? { recurrence: null } : {}),
    })),
    [scope, setScope] = useState(""),
    [deleting, setDeleting] = useState(false),
    [overlap, setOverlap] = useState(false),
    [notesOpen, setNotesOpen] = useState(() => !!options.occurrence?.note)
  const action = useAsync(),
    o = options.occurrence
  const synced = !!(o && isSyncedCourse(o))
  const readOnly = child.archived || synced || !!(o && isDone(data, o))
  const locked = action.busy || readOnly || deleting
  const durationMinutes = minutes(task.endTime) - minutes(task.startTime)
  const durationError =
    durationMinutes <= 0
      ? "持续时长必须大于0分钟。"
      : minutes(task.endTime) > 1439
        ? "结束时间超出当天，请缩短持续时长或提前开始时间。"
        : ""
  const update = (next: Partial<Task>) => {
    if (durationError && action.error === durationError) action.setError("")
    setTask((t) => ({
      ...t,
      ...next,
      ...(next.startTime !== undefined && next.endTime === undefined
        ? {
            endTime: timeAt(
              Math.min(1439, minutes(next.startTime) + minutes(t.endTime) - minutes(t.startTime)),
            ),
          }
        : {}),
    }))
    setOverlap(false)
  }
  const rule = task.recurrence
  async function save() {
    if (synced) throw Error("美森课程由约课插件同步，不能手动修改、删除或完成。")
    if (readOnly)
      throw Error(child.archived ? "当前孩子仅可查看。" : "已完成任务已冻结，请先撤销完成。")
    if (!o && !data.categories.some((c) => c.id === task.categoryId && c.active))
      throw Error("请选择可用的任务类型，配置中的类型可能已停用。")
    if (durationError) throw Error(durationError)
    if (o?.recurring && !onDraftSave && !scope) throw Error("请选择修改范围。")
    if (
      !overlap &&
      (getOccurrences
        ? getOccurrences(task.startDate)
        : occurrences(data, task.startDate, task.startDate)
      ).some(
        (x) =>
          x.occurrenceKey !== o?.occurrenceKey &&
          x.startTime < task.endTime &&
          x.endTime > task.startTime,
      )
    ) {
      setOverlap(true)
      return
    }
    if (onDraftSave) {
      onDraftSave({ ...task, recurrence: null })
      onClose()
      return
    }
    await runtime.command(
      o ? "task.edit" : "task.create",
      o ? { occurrenceKey: o.occurrenceKey, task, scope: o.recurring ? scope : "only" } : { task },
    )
    onClose()
  }
  const setRule = (next: Partial<NonNullable<Task["recurrence"]>>) =>
    update({ recurrence: { ...rule!, ...next } })
  return (
    <Modal
      title={synced ? "查看课程" : o ? "编辑任务" : "新建任务"}
      id="taskDialog"
      size="complex"
      keyboardScroll
      onClose={onClose}
      footer={
        <>
          {o && !synced && (
            <Button
              id="deleteTaskBtn"
              type="button"
              variant="destructive"
              className="task-delete-action"
              disabled={action.busy || readOnly || deleting}
              onClick={() => {
                if (onDraftDelete) {
                  onDraftDelete()
                  onClose()
                } else setDeleting(true)
              }}
            >
              删除任务
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={action.busy || deleting}
            onClick={onClose}
          >
            {synced ? "关闭" : "取消"}
          </Button>
          {!synced && (
            <Button type="submit" form="taskForm" disabled={action.busy || readOnly || deleting}>
              {action.busy ? "正在保存…" : "保存任务"}
            </Button>
          )}
        </>
      }
    >
      <form
        id="taskForm"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault()
          if (!deleting) void action.run(save)
        }}
      >
        {readOnly && (
          <p className="notice" role="status">
            {synced
              ? "这是美森同步课程，时间和完成状态跟随美森，不能手动修改、删除或完成。"
              : child.archived
                ? "孩子已归档，当前仅可查看任务。"
                : "已完成任务已冻结，请先点击日历中的圆圈取消完成，再进行修改。"}
          </p>
        )}
        <fieldset disabled={locked} className="task-editor-fields">
          <div className="task-identity-grid">
            <Field label="任务名称" id="taskTitle">
              {o ? (
                <Input
                  id="taskTitle"
                  autoComplete="off"
                  value={task.title}
                  onChange={(e) => update({ title: e.target.value })}
                  required
                  maxLength={200}
                  autoFocus
                />
              ) : (
                <TaskTitle
                  id="taskTitle"
                  value={task.title}
                  data={data}
                  onCreatePreset={onCreatePreset}
                  onChange={(title) => update({ title })}
                  onPreset={(p) =>
                    update({
                      title: p.title,
                      categoryId: p.categoryId || task.categoryId,
                      startTime: p.startTime,
                      endTime: p.endTime,
                      points: p.points,
                    })
                  }
                />
              )}
            </Field>
            <Field label="任务类型" id="taskCategory">
              <Choice
                id="taskCategory"
                label="任务类型"
                openDownwards
                disabled={locked}
                value={task.categoryId}
                onChange={(categoryId) => update({ categoryId })}
                options={data.categories
                  .filter((c) => c.active || c.id === task.categoryId)
                  .map((c) => ({
                    value: c.id,
                    label: c.name + (c.active ? "" : "（已停用）"),
                    color: c.color,
                  }))}
              />
            </Field>
            <Field label="奖励积分" id="taskPoints">
              <NumberPicker
                id="taskPoints"
                label="奖励积分"
                disabled={locked}
                min={0}
                max={100}
                step={5}
                loop
                value={task.points}
                onChange={(points) => update({ points })}
                required
              />
            </Field>
          </div>
          <div className="task-schedule-grid">
            <Field label="日期" id="taskDate">
              <DatePicker
                id="taskDate"
                disabled={locked}
                value={task.startDate}
                onChange={(startDate) => update({ startDate })}
              />
            </Field>
            <Field label="开始时间" id="taskStart">
              <TimePicker
                id="taskStart"
                disabled={locked}
                value={task.startTime}
                onChange={(startTime) => update({ startTime })}
              />
            </Field>
            <Field label="持续时长" id="taskDuration" error={durationError || undefined}>
              <TimePicker
                id="taskDuration"
                disabled={locked}
                kind="duration"
                maxDurationMinutes={1439 - minutes(task.startTime)}
                value={timeAt(Math.max(0, durationMinutes))}
                onChange={(duration) =>
                  update({ endTime: timeAt(minutes(task.startTime) + minutes(duration)) })
                }
              />
            </Field>
          </div>
          <div className="task-notes">
            <Button
              type="button"
              variant="ghost"
              className="task-notes-toggle"
              aria-expanded={notesOpen}
              aria-controls="taskNotePanel"
              onClick={() => setNotesOpen((open) => !open)}
            >
              {notesOpen ? "收起备注" : task.note ? "查看备注" : "添加备注（选填）"}
            </Button>
            <div id="taskNotePanel" hidden={!notesOpen}>
              <Field label="备注" id="taskNote">
                <Textarea
                  id="taskNote"
                  value={task.note}
                  onChange={(e) => update({ note: e.target.value })}
                  maxLength={5000}
                />
              </Field>
            </div>
          </div>
          {!onDraftSave && (
            <section
              className="recurrence-section"
              aria-labelledby="recurrenceTitle"
              data-expanded={!!rule}
            >
              <div className="switch-field">
                <div>
                  <label id="recurrenceTitle" htmlFor="taskRepeat">
                    重复任务
                  </label>
                  <p>按固定规则自动安排后续任务</p>
                </div>
                <Switch
                  id="taskRepeat"
                  disabled={locked}
                  checked={!!rule}
                  onCheckedChange={(checked) =>
                    update({
                      recurrence: checked
                        ? {
                            freq: "daily",
                            interval: 1,
                            endType: "never",
                            weekdays: [(parseDate(task.startDate).getDay() + 6) % 7],
                            monthDay: Number(task.startDate.slice(8)),
                          }
                        : null,
                    })
                  }
                />
              </div>
              {rule && (
                <div className="recurrence-fields">
                  <div className="form-grid">
                    <Field label="重复频率" id="repeatFreq">
                      <Choice
                        id="repeatFreq"
                        label="重复频率"
                        disabled={locked}
                        value={rule.freq}
                        onChange={(freq) => setRule({ freq: freq as typeof rule.freq })}
                        options={[
                          { value: "daily", label: "每天" },
                          { value: "weekly", label: "每周" },
                          { value: "monthly", label: "每月" },
                        ]}
                      />
                    </Field>
                    <Field label="间隔" id="repeatInterval">
                      <NumberPicker
                        id="repeatInterval"
                        label="间隔"
                        disabled={locked}
                        min={1}
                        max={15}
                        loop
                        value={rule.interval}
                        onChange={(interval) => setRule({ interval })}
                        required
                      />
                    </Field>
                  </div>
                  {rule.freq === "weekly" && (
                    <fieldset className="weekday-picks">
                      <legend>重复星期</legend>
                      {["一", "二", "三", "四", "五", "六", "日"].map((day, index) => (
                        <label key={day}>
                          <Checkbox
                            name="repeatWeekday"
                            value={index}
                            disabled={locked}
                            checked={rule.weekdays?.includes(index)}
                            onCheckedChange={(checked) =>
                              setRule({
                                weekdays: checked
                                  ? [...(rule.weekdays || []), index]
                                  : (rule.weekdays || []).filter((i) => i !== index),
                              })
                            }
                          />
                          周{day}
                        </label>
                      ))}
                    </fieldset>
                  )}
                  {rule.freq === "monthly" && (
                    <div className="form-grid">
                      <Field label="每月日期" id="repeatMonthDay">
                        <MonthDayPicker
                          id="repeatMonthDay"
                          disabled={locked}
                          value={rule.monthDay || Number(task.startDate.slice(8))}
                          onChange={(monthDay) => setRule({ monthDay })}
                        />
                      </Field>
                    </div>
                  )}
                  <div className="form-grid recurrence-end-grid">
                    <Field label="结束方式" id="repeatEndType">
                      <Choice
                        id="repeatEndType"
                        label="结束方式"
                        disabled={locked}
                        value={rule.endType}
                        onChange={(endType) =>
                          setRule({
                            endType: endType as typeof rule.endType,
                            until: rule.until || addDays(task.startDate, 30),
                            count: rule.count || 10,
                          })
                        }
                        options={[
                          { value: "never", label: "永不结束" },
                          { value: "until", label: "截止日期" },
                          { value: "count", label: "重复次数" },
                        ]}
                      />
                    </Field>
                    {rule.endType === "until" && (
                      <Field label="截止日期" id="repeatUntil">
                        <DatePicker
                          id="repeatUntil"
                          disabled={locked}
                          value={rule.until || addDays(task.startDate, 30)}
                          onChange={(until) => setRule({ until })}
                        />
                      </Field>
                    )}
                    {rule.endType === "count" && (
                      <Field
                        label="重复次数"
                        id="repeatCount"
                        help={
                          o
                            ? "选择“本次及以后”时：未修改则保留原剩余次数；修改后从本次起按新次数安排。"
                            : undefined
                        }
                      >
                        <NumberPicker
                          id="repeatCount"
                          label="重复次数"
                          disabled={locked}
                          min={1}
                          max={60}
                          loop
                          value={rule.count || 10}
                          required
                          onChange={(count) => setRule({ count })}
                        />
                      </Field>
                    )}
                    {rule.endType === "never" && (
                      <div className="form-field recurrence-summary">
                        <span>结束条件</span>
                        <p>持续安排</p>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}
          {o?.recurring && !onDraftSave && (
            <Field label="修改范围" id="taskScope">
              <Choice
                id="taskScope"
                label="修改范围"
                disabled={locked}
                value={scope}
                onChange={setScope}
                options={[
                  { value: "", label: "请选择修改范围" },
                  { value: "only", label: "仅这一次" },
                  { value: "future", label: "本次及以后" },
                  { value: "all", label: "整个任务系列" },
                ]}
              />
            </Field>
          )}
          {overlap && (
            <p className="notice" id="taskNotice">
              这个时段已有其他任务。再次点击保存仍可保存。
            </p>
          )}
          <ErrorText message={action.error} id="taskError" />
        </fieldset>
      </form>
      {deleting && <DeleteTask o={o!} onClose={() => setDeleting(false)} finish={onClose} />}
    </Modal>
  )
}
function DeleteTask({
  o,
  onClose,
  finish,
}: {
  o: Occurrence
  onClose: () => void
  finish: () => void
}) {
  const [scope, setScope] = useState("only")
  return (
    <Confirm
      title="删除任务？"
      description="已完成的历史记录和积分流水会保留。"
      label="删除任务"
      work={async () => {
        await runtime.command("task.delete", {
          occurrenceKey: o.occurrenceKey,
          scope: o.recurring ? scope : "series",
        })
        finish()
      }}
      onClose={onClose}
    >
      {o.recurring && (
        <Field id="deleteTaskScope" label="删除范围">
          <Choice
            id="deleteTaskScope"
            label="删除范围"
            value={scope}
            onChange={setScope}
            options={[
              { value: "only", label: "仅这一次" },
              { value: "series", label: "整个系列的未完成安排" },
            ]}
          />
        </Field>
      )}
    </Confirm>
  )
}
export function PresetEditor({
  id,
  data,
  onClose,
  expectedRevision,
  onSaved,
  quickEdit = false,
}: {
  id?: string
  data: BusinessData
  onClose: () => void
  expectedRevision?: number
  onSaved?: () => void
  quickEdit?: boolean
}) {
  const p = data.taskPresets.find((p) => p.id === id),
    [value, setValue] = useState({
      title: p?.title || "",
      categoryId: p?.categoryId || data.categories.find((c) => c.active)?.id || "",
      startTime: p?.startTime || "17:00",
      endTime: p?.endTime || "17:30",
      points: p?.points ?? 5,
    }),
    action = useAsync()
  const durationMinutes = minutes(value.endTime) - minutes(value.startTime)
  const durationError =
    durationMinutes <= 0
      ? "持续时长必须大于0分钟。"
      : minutes(value.endTime) > 1439
        ? "结束时间超出当天，请缩短持续时长或提前开始时间。"
        : ""
  const update = (next: Partial<typeof value>) =>
    setValue((v) => ({
      ...v,
      ...next,
      ...(next.startTime !== undefined && next.endTime === undefined
        ? {
            endTime: timeAt(
              Math.min(1439, minutes(next.startTime) + minutes(v.endTime) - minutes(v.startTime)),
            ),
          }
        : {}),
    }))
  return (
    <Modal
      id="taskPresetEditorDialog"
      title={p ? "编辑常用任务" : "添加常用任务"}
      onClose={() => {
        if (!quickEdit || !runtime.getSnapshot().unconfirmed) onClose()
      }}
      footer={
        <>
          <Button
            variant="outline"
            type="button"
            disabled={action.busy || (quickEdit && runtime.getSnapshot().unconfirmed)}
            onClick={onClose}
          >
            取消
          </Button>
          <Button type="submit" form="taskPresetForm" disabled={action.busy}>
            {action.busy ? "正在保存…" : "保存配置"}
          </Button>
        </>
      }
    >
      <form
        id="taskPresetForm"
        onSubmit={(e) => {
          e.preventDefault()
          void action.run(async () => {
            if (durationError) throw Error(durationError)
            if (!data.categories.some((c) => c.id === value.categoryId && c.active))
              throw Error("请选择可用的任务类型。")
            await runtime.command(
              "preset.save",
              { preset: { ...(id ? { id } : {}), ...value } },
              expectedRevision,
            )
            onSaved?.()
            onClose()
          })
        }}
      >
        <fieldset disabled={action.busy || (quickEdit && runtime.getSnapshot().unconfirmed)}>
          <Field label="任务名称" id="presetTitle">
            <Input
              id="presetTitle"
              value={value.title}
              onChange={(e) => update({ title: e.target.value })}
              required
              maxLength={80}
            />
          </Field>
          <div className="form-grid preset-category-points-grid">
            <Field label="任务类型" id="presetCategory">
              <Choice
                id="presetCategory"
                label="任务类型"
                openDownwards
                value={value.categoryId}
                onChange={(categoryId) => update({ categoryId })}
                options={data.categories
                  .filter((c) => c.active)
                  .map((c) => ({ value: c.id, label: c.name, color: c.color }))}
              />
            </Field>
            <Field label="奖励积分" id="presetPoints">
              <NumberPicker
                id="presetPoints"
                label="奖励积分"
                min={0}
                max={100}
                step={5}
                loop
                value={value.points}
                onChange={(points) => update({ points })}
                required
              />
            </Field>
          </div>
          <div className="form-grid preset-time-grid">
            <Field label="开始时间" id="presetStart">
              <TimePicker
                id="presetStart"
                value={value.startTime}
                onChange={(startTime) => update({ startTime })}
              />
            </Field>
            <Field label="持续时长" id="presetDuration" error={durationError || undefined}>
              <TimePicker
                id="presetDuration"
                kind="duration"
                maxDurationMinutes={1439 - minutes(value.startTime)}
                value={timeAt(Math.max(0, durationMinutes))}
                onChange={(duration) =>
                  update({ endTime: timeAt(minutes(value.startTime) + minutes(duration)) })
                }
              />
            </Field>
          </div>
          {quickEdit ? (
            action.error && (
              <p id="taskPresetEditorError" className="form-error" role="alert">
                {action.error}
                {runtime.getSnapshot().unconfirmed ? " 请重试保存配置以确认原操作。" : ""}
              </p>
            )
          ) : (
            <ErrorText message={action.error} id="taskPresetEditorError" />
          )}
        </fieldset>
      </form>
    </Modal>
  )
}
export function CategoryEditor({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState(""),
    [color, setColor] = useState("#5b8def"),
    action = useAsync()
  return (
    <Modal
      id="categoryCreateDialog"
      title="添加任务类型"
      size="small"
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="outline" disabled={action.busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" form="categoryCreateForm" disabled={action.busy}>
            {action.busy ? "正在添加…" : "添加类型"}
          </Button>
        </>
      }
    >
      <form
        id="categoryCreateForm"
        onSubmit={(e) => {
          e.preventDefault()
          void action.run(async () => {
            await runtime.command("category.save", { category: { name: name.trim(), color } })
            onClose()
          })
        }}
      >
        <fieldset disabled={action.busy}>
          <Field id="newCategoryName" label="类型名称">
            <Input
              id="newCategoryName"
              required
              maxLength={20}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field id="newCategoryColor" label="类型颜色">
            <Input
              id="newCategoryColor"
              type="color"
              value={color}
              onChange={(e) => setColor(e.target.value)}
            />
          </Field>
          <ErrorText message={action.error} />
        </fieldset>
      </form>
    </Modal>
  )
}

// All seven cells share the height of their week, even when a task list is tall.
function visibleWeek(el: HTMLElement, target: string): MonthPosition | undefined {
  const top = el.getBoundingClientRect().top
  const line = top + Math.min(el.clientHeight * 0.22, 130)
  const cells = el.querySelectorAll<HTMLElement>("[data-cell-day]")
  for (let i = 0; i < cells.length; i += 7) {
    const rect = cells[i].getBoundingClientRect()
    if (rect.bottom <= line) continue
    if (rect.top > line) return
    let date = cells[i].dataset.cellDay!
    for (let j = i; j < i + 7; j++) {
      const day = cells[j].dataset.cellDay!
      if (day === target || day.endsWith("-01")) date = day
      if (day === target) break
    }
    return { date, offset: rect.top - top }
  }
}

function MonthCalendar({
  data,
  holidays,
  target,
  navigation,
  openTask,
  onToggle,
  onEdit,
  readOnly,
  busy,
  pendingOccurrences,
  onMonth,
  savedPosition,
  onPosition,
  quickEdit,
}: {
  data: BusinessData
  holidays: HolidayCalendar
  target: string
  navigation: number
  openTask: (options: Options) => void
  onToggle: (o: Occurrence) => void
  onEdit: (o: Occurrence) => void
  readOnly: boolean
  busy: boolean
  pendingOccurrences: ReadonlySet<string>
  onMonth: (m: string, date: string) => void
  savedPosition?: MonthPosition
  onPosition: (position: MonthPosition) => void
  quickEdit: CalendarQuickEdit
}) {
  const scroll = useRef<HTMLDivElement>(null),
    frame = useRef(0),
    idle = useRef(0),
    touchPhase = useRef<"idle" | "touching" | "coasting" | "interrupted">("idle"),
    [touch, setTouch] = useState(() => window.matchMedia("(pointer: coarse)").matches)
  const [anchor, setAnchor] = useState<{ date: string; offset?: number }>(() =>
    savedPosition?.date === target ? savedPosition : { date: target },
  )
  useEffect(() => {
    const query = window.matchMedia("(pointer: coarse)")
    const sync = () => setTouch(query.matches)
    query.addEventListener("change", sync)
    return () => query.removeEventListener("change", sync)
  }, [])
  // Leave room for a full portrait drag and momentum on either side of the
  // visible weeks. Never grow the window in response to a scroll event.
  const week = startWeek(anchor.date),
    bufferWeeks = 10,
    from = touch ? addDays(week, -bufferWeeks * 7) : startWeek(shiftMonth(anchor.date, -2) + "-01"),
    to = touch
      ? addDays(week, (bufferWeeks + 8) * 7 - 1)
      : addDays(startWeek(addDays(shiftMonth(anchor.date, 4) + "-01", -1)), 6),
    days = useMemo(
      () => rangeDates(from, to).map((date) => calendarDay(date, holidays)),
      [from, to, holidays],
    ),
    currentDate = today(),
    items = useMemo(
      () =>
        quickEdit.active
          ? draftOccurrences(quickEdit.baseData, from, to, quickEdit.draft)
          : occurrences(data, from, to),
      [data, from, to, quickEdit.active, quickEdit.baseData, quickEdit.draft],
    ),
    byDay = new Map<string, Occurrence[]>()
  for (const o of items) byDay.set(o.date, [...(byDay.get(o.date) || []), o])
  useLayoutEffect(() => {
    setAnchor(savedPosition?.date === target ? savedPosition : { date: target })
    return () => {
      cancelAnimationFrame(frame.current)
      frame.current = 0
      window.clearTimeout(idle.current)
      touchPhase.current = "idle"
    }
  }, [target, navigation])
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    const cell = el.querySelector<HTMLElement>(`[data-cell-day="${anchor.date}"]`)
    if (!cell) return
    const offset = anchor.offset ?? el.querySelector<HTMLElement>(".weekday-row")!.offsetHeight
    el.scrollTop += cell.getBoundingClientRect().top - el.getBoundingClientRect().top - offset
    // Two empty months can have identical scrollTop, so navigation may not
    // dispatch a scroll event to update the title or remembered position.
    onMonth(anchor.date.slice(0, 7), anchor.date)
    onPosition({ date: anchor.date, offset })
  }, [anchor, from])

  function recenter() {
    window.clearTimeout(idle.current)
    const el = scroll.current
    if (!el || touchPhase.current === "touching") return
    touchPhase.current = touchPhase.current === "interrupted" ? "touching" : "idle"
    const current = visibleWeek(el, target)
    if (!current) return
    // Short scrolls can stay in the existing grid without a layout or scrollTop write.
    const moved = touch
      ? current.date < addDays(week, -7) || current.date >= addDays(week, 14)
      : monthStart(current.date) !== monthStart(anchor.date)
    if (moved) setAnchor(current)
  }
  function scheduleRecenter() {
    window.clearTimeout(idle.current)
    // Fallback for browsers without scrollend, and for wheel / keyboard input.
    if (touchPhase.current === "idle" || touchPhase.current === "coasting")
      idle.current = window.setTimeout(recenter, 160)
  }

  function onScroll() {
    scheduleRecenter()
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      const el = scroll.current
      const current = el && visibleWeek(el, target)
      if (!current) return
      onMonth(current.date.slice(0, 7), current.date)
      onPosition(current)
    })
  }
  function releaseTouch() {
    touchPhase.current = "coasting"
    scheduleRecenter()
  }
  return (
    <div
      className={`month-scroll ${touch ? "touch-month" : "pointer-month"}`}
      id="monthCalendar"
      ref={scroll}
      onScroll={onScroll}
      onScrollEnd={() => {
        if (touchPhase.current === "coasting" || touchPhase.current === "interrupted") recenter()
      }}
      onWheel={() => {
        if (touchPhase.current === "coasting") touchPhase.current = "idle"
        scheduleRecenter()
      }}
      onTouchStart={() => {
        // Wait for the browser to cancel the previous fling before shifting the grid.
        touchPhase.current = touchPhase.current === "coasting" ? "interrupted" : "touching"
        window.clearTimeout(idle.current)
      }}
      onTouchMove={() => {
        if (touchPhase.current === "interrupted") recenter()
      }}
      onTouchEnd={releaseTouch}
      onTouchCancel={releaseTouch}
      tabIndex={0}
      aria-label="连续月历，滚动查看前后月份"
    >
      <div className="month-content">
        <div className="weekday-row">
          {["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map((d) => (
            <div key={d}>{d}</div>
          ))}
        </div>
        <div className="month-grid">
          {days.map((day) => {
            const { date } = day,
              tasks = byDay.get(date) || [],
              first = date.endsWith("-01")
            return (
              <div
                className={`month-cell month-band-${Number(date.slice(5, 7)) % 2} ${day.weekend ? "weekend" : ""} ${date === currentDate ? "today" : ""} ${first ? "month-start" : ""} ${quickEdit.active && quickEdit.drag.hover === date ? "quick-edit-drop-target" : ""}`}
                key={date}
                data-cell-day={date}
              >
                <Button
                  variant="ghost"
                  className="day-open"
                  data-day={date}
                  title={day.detail}
                  aria-label={`${date === currentDate ? "今天，" : ""}${day.label}，${tasks.length}项任务，${quickEdit.active ? "放置选中的任务" : "新建任务"}`}
                  disabled={readOnly || (quickEdit.active && quickEdit.frozen)}
                  onClick={() => {
                    if (quickEdit.active) quickEdit.placeSelected(date)
                    else if (!busy) openTask({ date })
                  }}
                >
                  <span>{first ? `${Number(date.slice(5, 7))}月1日` : Number(date.slice(8))}</span>
                  {day.badge}
                </Button>
                <div className="month-tasks">
                  {tasks.map((o) => (
                    <div
                      key={o.occurrenceKey}
                      className={`month-task ${isDone(data, o) ? "done" : ""}`}
                      data-month-occ={o.occurrenceKey}
                      aria-busy={pendingOccurrences.has(o.occurrenceKey) || undefined}
                      style={
                        {
                          "--task-color":
                            data.categories.find((c) => c.id === o.categoryId)?.color || "#68716c",
                        } as React.CSSProperties
                      }
                      onPointerDownCapture={
                        quickEdit.active &&
                        !quickEdit.frozen &&
                        (isDone(data, o) || isSyncedCourse(o))
                          ? (event) =>
                              quickEdit.blockedDrag(
                                event,
                                isSyncedCourse(o)
                                  ? "美森课程由约课插件同步，不能拖动或删除。"
                                  : undefined,
                              )
                          : undefined
                      }
                      onClickCapture={
                        quickEdit.active && (isDone(data, o) || isSyncedCourse(o))
                          ? quickEdit.blockedClick
                          : undefined
                      }
                    >
                      {quickEdit.active ? (
                        <QuickEditTask edit={quickEdit} occurrence={o} />
                      ) : (
                        <CalendarTaskActions
                          occurrence={o}
                          completed={isDone(data, o)}
                          readOnly={readOnly}
                          busy={pendingOccurrences.has(o.occurrenceKey)}
                          onToggle={onToggle}
                          onEdit={onEdit}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
