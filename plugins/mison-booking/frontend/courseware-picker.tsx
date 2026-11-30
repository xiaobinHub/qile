import { useEffect, useRef, useState, useId, useLayoutEffect } from "react"
import { ChevronRight, Folder, FileText } from "lucide-react"
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from "@shared/components/ui/collapsible"
import { RadioGroup, RadioGroupItem } from "@shared/components/ui/radio-group"
import { Field, FieldLabel, FieldTitle, FieldDescription } from "@shared/components/ui/field"
import { StatusBadge } from "@shared/components/status-badge"
import { ToggleGroup, ToggleGroupItem } from "@shared/components/ui/toggle-group"
import { request } from "./api"
import { Button, Empty, Notice, Overlay } from "./ui"
import type { Booking, Category, Courseware, Draft, PluginContext } from "./types"
function CategoryBranch({
  nodes,
  selected,
  onSelect,
}: {
  nodes: Category[]
  selected: string
  onSelect(id: string): void
}) {
  return (
    <ul>
      {nodes.map((node) => (
        <li key={node.id}>
          {node.children.length ? (
            <Collapsible defaultOpen>
              <CollapsibleTrigger asChild>
                <Button variant="ghost" size="sm" className="mison-category-item">
                  <Folder size={15} />
                  <span>{node.name}</span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <CategoryBranch nodes={node.children} selected={selected} onSelect={onSelect} />
              </CollapsibleContent>
            </Collapsible>
          ) : (
            <Button
              variant={selected === node.id ? "secondary" : "ghost"}
              aria-pressed={selected === node.id}
              size="sm"
              className="mison-category-item"
              onClick={() => onSelect(node.id)}
            >
              <ChevronRight size={14} />
              <span>{node.name}</span>
            </Button>
          )}
        </li>
      ))}
    </ul>
  )
}
const firstLeaf = (nodes: Category[]): string => {
  for (const n of nodes) {
    if (!n.children.length) return n.id
    const id = firstLeaf(n.children)
    if (id) return id
  }
  return ""
}

function findLeaf(nodes: Category[], id: string): Category | null {
  for (const node of nodes) {
    if (node.id === id && !node.children.length) return node
    const match = findLeaf(node.children, id)
    if (match) return match
  }
  return null
}

export function CoursewarePicker({
  context,
  draft,
  start,
  booking,
  busy,
  externalError,
  pending,
  onReconcile,
  onClose,
  onUse,
}: {
  context: PluginContext
  busy: boolean
  externalError: string
  pending: boolean
  onReconcile(): void
  onClose(): void
  onUse(course: Courseware): void
} & (
  | { draft: Draft; start: string; booking?: never }
  | { booking: Booking; draft?: never; start?: never }
)) {
  const [nodes, setNodes] = useState<Category[]>([]),
    [draftCategory, setDraftCategory] = useState("")
  const [bookingLevel, setBookingLevel] = useState<{ path: string; node: Category } | null>(null)
  const [categoryAttempt, setCategoryAttempt] = useState(0)
  const [items, setItems] = useState<Courseware[]>([]),
    [cursor, setCursor] = useState<string | null>(null)
  const [choice, setChoice] = useState<Courseware | null>(null),
    [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [source, setSource] = useState<"category" | "unlearned">("category")
  const generation = useRef(0)
  const listRef = useRef<HTMLElement>(null)
  const currentRowRef = useRef<HTMLDivElement>(null)
  const positionCurrentRow = useRef(false)
  const sentinel = useRef<HTMLDivElement>(null)
  const attempted = useRef<string | null>(null)
  const currentCoursewareId = booking?.courseware?.id
  const listPath = booking ? `bookings/${encodeURIComponent(booking.key)}/courseware` : "courseware"
  const categoriesPath = booking
    ? `${listPath}?${new URLSearchParams({ snapshotVersion: booking.snapshotVersion })}`
    : "courseware/categories"
  const booked = Boolean(booking)
  const level = bookingLevel?.path === categoriesPath ? bookingLevel.node : null
  const category = booked ? (level?.id ?? "") : draftCategory
  useEffect(() => {
    let alive = true
    if (booked) {
      setLoading(true)
      setError("")
    }
    request<{ nodes: Category[]; currentCategoryId?: string | null }>(context, categoriesPath)
      .then((r) => {
        if (!alive) return
        if (booked) {
          const current = r.currentCategoryId ? findLeaf(r.nodes, r.currentCategoryId) : null
          setBookingLevel(current ? { path: categoriesPath, node: current } : null)
          if (!current) setLoading(false)
          return
        }
        const initial = firstLeaf(r.nodes)
        setNodes(r.nodes)
        setDraftCategory(initial)
        if (!initial) setLoading(false)
      })
      .catch((e) => {
        if (alive) {
          setError(e.message)
          setLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [context, categoriesPath, booked, categoryAttempt])
  async function load(append = false) {
    const seq = ++generation.current
    const active = () => seq === generation.current && !context.signal.aborted
    setLoading(true)
    setError("")
    const query = new URLSearchParams({ categoryId: category })
    if (booking) {
      query.set("snapshotVersion", booking.snapshotVersion)
    } else {
      query.set("draftId", draft.id)
      query.set("slotStart", start)
      query.set("source", source)
    }
    const targetId = append ? undefined : currentCoursewareId
    const loaded: Courseware[] = []
    let nextCursor = append ? cursor : null
    let foundCurrent = false
    try {
      do {
        if (nextCursor) query.set("cursor", nextCursor)
        const page = await request<{ items: Courseware[]; nextCursor: string | null }>(
          context,
          `${listPath}?${query}`,
        )
        if (!active()) return
        loaded.push(...page.items)
        nextCursor = page.nextCursor
        foundCurrent = Boolean(targetId && page.items.some((course) => course.id === targetId))
      } while (targetId && !foundCurrent && nextCursor)
    } catch (e) {
      if (active()) setError((e as Error).message)
    } finally {
      if (active()) {
        positionCurrentRow.current = foundCurrent
        if (!append || loaded.length) setItems((old) => (append ? [...old, ...loaded] : loaded))
        setCursor(nextCursor)
        setLoading(false)
      }
    }
  }
  useEffect(() => {
    attempted.current = null
    positionCurrentRow.current = false
    setChoice(null)
    setItems([])
    setCursor(null)
    if (category || source === "unlearned") void load()
    return () => {
      generation.current++
    }
  }, [
    category,
    source,
    context,
    draft?.id,
    draft?.revision,
    start,
    booking?.key,
    booking?.snapshotVersion,
    currentCoursewareId,
  ])
  useLayoutEffect(() => {
    if (!positionCurrentRow.current) return
    positionCurrentRow.current = false
    const list = listRef.current
    const row = currentRowRef.current
    if (!list || !row) return
    const precedingRow = row.previousElementSibling ?? row
    const offset = precedingRow.getBoundingClientRect().top - list.getBoundingClientRect().top
    list.scrollTop += offset - list.clientTop - parseFloat(getComputedStyle(list).paddingTop)
  }, [items])
  useEffect(() => {
    const target = sentinel.current
    const root = listRef.current
    if (!target || !root || !cursor || loading) return
    const page = cursor
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting) || attempted.current === page) return
        attempted.current = page
        void load(true)
      },
      { root, rootMargin: "160px" },
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [cursor, loading, category, source])
  const fieldId = useId()
  const taken = draft?.lessons.filter((l) => l.start !== start).map((l) => l.courseware?.id) ?? []
  const singleColumn = source === "unlearned" || (booked && !level)
  return (
    <Overlay
      wide
      contained
      className={booked ? "mison-booked-courseware-picker" : undefined}
      title="更换课件"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          {booking ? (
            <dl className="mison-booking-details-fields mison-booked-courseware-summary">
              <div>
                <dt>当前课件：</dt>
                <dd title={booking.courseware?.title}>{booking.courseware?.title}</dd>
              </div>
              <div>
                <dt>新课件：</dt>
                <dd title={choice?.title}>{choice?.title ?? "未选择"}</dd>
              </div>
            </dl>
          ) : (
            <small>选择课件和预览都不消耗预览次数</small>
          )}
          <Button variant="outline" onClick={onClose} disabled={busy}>
            {booking && pending ? "关闭" : "取消"}
          </Button>
          <Button
            disabled={!choice || busy || pending}
            onClick={() => choice && onUse({ ...choice, source })}
          >
            {busy ? (pending ? "核对中…" : "更换中…") : booking ? "确认更换" : "使用此课件"}
          </Button>
        </>
      }
    >
      {error || externalError ? (
        <Notice error>
          <span>{error || externalError}</span>
          {pending ? (
            <Button variant="outline" disabled={busy} onClick={onReconcile}>
              {booking ? "核对更换结果" : "核对课件操作"}
            </Button>
          ) : null}
        </Notice>
      ) : null}
      {booking ? null : (
        <ToggleGroup
          className="mison-course-source"
          type="single"
          value={source}
          onValueChange={(value) => {
            if (value) setSource(value as "category" | "unlearned")
          }}
          aria-label="课件来源"
          disabled={busy || pending}
        >
          <ToggleGroupItem value="category">按分类选择</ToggleGroupItem>
          <ToggleGroupItem value="unlearned">待补学内容</ToggleGroupItem>
        </ToggleGroup>
      )}
      <div className={`mison-course-picker${singleColumn ? " is-single" : ""}`}>
        {level ? (
          <aside className="mison-course-level" aria-label="当前级别">
            <Folder size={16} aria-hidden="true" />
            <span>{level.name}</span>
          </aside>
        ) : null}
        {!booking && source === "category" ? (
          <nav aria-label="课件分类">
            {nodes.length ? (
              <CategoryBranch nodes={nodes} selected={category} onSelect={setDraftCategory} />
            ) : (
              <p className="mison-caption">{loading ? "正在加载分类…" : "暂无分类"}</p>
            )}
          </nav>
        ) : null}
        <section ref={listRef} aria-label="选择课件">
          <RadioGroup
            aria-label="选择课件"
            value={choice?.id ?? ""}
            onValueChange={(id) => setChoice(items.find((item) => item.id === id) ?? null)}
            disabled={busy || pending}
          >
            {items.map((course) => {
              const isCurrentCourseware = course.id === currentCoursewareId
              const bookingStatus = isCurrentCourseware
                ? "当前课件"
                : booking && course.selectedElsewhere
                  ? "预约中"
                  : null
              const disabled =
                !course.active ||
                course.selectedElsewhere ||
                taken.includes(course.id) ||
                isCurrentCourseware
              const learned = course.learned === null ? "" : course.learned ? "已学过" : "未学"
              const detail = booking
                ? (disabled && !bookingStatus ? "不可选择" : "")
                : [course.categoryName, disabled ? "不可选择 / 本次其他课时已选" : learned]
                    .filter(Boolean)
                    .join(" · ")
              return (
                <Field
                  ref={isCurrentCourseware ? currentRowRef : undefined}
                  orientation="horizontal"
                  data-disabled={disabled && !bookingStatus}
                  key={course.id}
                  className="mison-course-option"
                >
                  <RadioGroupItem
                    id={`${fieldId}-${course.id}`}
                    value={course.id}
                    disabled={disabled || busy || pending}
                  />
                  <FieldLabel
                    htmlFor={`${fieldId}-${course.id}`}
                    className={`mison-course-choice${bookingStatus ? " peer-disabled:opacity-100" : ""}`}
                  >
                    <FileText />
                    <div>
                      <FieldTitle className={booking ? "max-w-full flex-wrap" : undefined}>
                        {course.title}
                        {bookingStatus ? (
                          <StatusBadge tone="success">{bookingStatus}</StatusBadge>
                        ) : null}
                        {booking && course.learned ? <StatusBadge tone="warning">学过</StatusBadge> : null}
                      </FieldTitle>
                      {detail ? <FieldDescription>{detail}</FieldDescription> : null}
                    </div>
                  </FieldLabel>
                </Field>
              )
            })}
          </RadioGroup>
          {!items.length ? (
            booked && !level && !loading ? (
              <Empty title={error ? "当前级别读取失败" : "暂未识别当前级别"} icon={<FileText />}>
                <Button
                  variant="outline"
                  disabled={busy || pending}
                  onClick={() => setCategoryAttempt((attempt) => attempt + 1)}
                >
                  重试
                </Button>
              </Empty>
            ) : (
              <Empty title={loading ? "正在加载课件…" : "暂无课件"} />
            )
          ) : null}
          {cursor ? (
            <div ref={sentinel} className="mison-load-more" role="status">
              {loading ? "正在加载更多课件…" : ""}
            </div>
          ) : null}
        </section>
      </div>
    </Overlay>
  )
}
