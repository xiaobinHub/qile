import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react"
import { Popover, PopoverTrigger } from "@shared/components/ui/popover"
import { ToggleGroup, ToggleGroupItem } from "@shared/components/ui/toggle-group"
import { Checkbox } from "@shared/components/ui/checkbox"
import { Switch } from "@shared/components/ui/switch"
import { Field, FieldLabel, FieldSet, FieldLegend } from "@shared/components/ui/field"
import { Card, CardHeader, CardTitle, CardAction, CardFooter } from "@shared/components/ui/card"
import { Badge } from "@shared/components/ui/badge"
import { ScrollArea } from "@shared/components/ui/scroll-area"
import { Separator } from "@shared/components/ui/separator"
import {
  InputGroup,
  InputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@shared/components/ui/input-group"
import { Star, ArrowRight, Clock3, ChevronDown, Search, SlidersHorizontal, X } from "lucide-react"
import { Avatar, Button, Empty, DatePicker, PopoverContent, teacherName, dateLabel } from "./ui"
import type { Teacher, TeacherFilters } from "./types"
import {
  captureFavoriteRemoval,
  playFavoriteRemoval,
  releaseTeacherListTail,
} from "./teacher-list-motion"

export type Filters = {
  nickname: string
  date: string
  times: string[]
  labels: string[]
  favoritesOnly: boolean
}
export const emptyFilters: Filters = {
  nickname: "",
  date: "",
  times: [],
  labels: [],
  favoritesOnly: false,
}

export function TeacherFilterBar({
  value,
  onChange,
  options,
  onSearch,
  onReset,
}: {
  value: Filters
  onChange(value: Filters): void
  options: TeacherFilters | null | undefined
  onSearch(): void
  onReset(): void
}) {
  const prefix = useId()
  const [labelsOpen, setLabelsOpen] = useState(false)
  const dateFilter = useRef<HTMLDivElement>(null)
  return (
    <form
      className="mison-filters"
      aria-label="筛选老师"
      onSubmit={(event) => {
        event.preventDefault()
        onSearch()
      }}
    >
      <InputGroup className="mison-search h-10">
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label="搜索老师姓名"
          placeholder="搜索老师姓名"
          value={value.nickname}
          onChange={(event) => onChange({ ...value, nickname: event.target.value })}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton type="submit" size="icon-sm" aria-label="搜索">
            <ArrowRight />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <div
        ref={dateFilter}
        className="mison-date-picker mison-date-filter"
        data-has-date={!!value.date || undefined}
      >
        <DatePicker
          aria-label="筛选日期"
          className="mison-date-filter-trigger"
          placeholder="筛选日期"
          value={value.date}
          onChange={(date) => onChange({ ...value, date })}
        />
        {value.date ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="mison-date-clear"
            aria-label="清空筛选日期"
            onClick={() => {
              onChange({ ...value, date: "" })
              dateFilter.current
                ?.querySelector<HTMLButtonElement>(".mison-date-filter-trigger")
                ?.focus({ preventScroll: true })
            }}
          >
            <X />
          </Button>
        ) : null}
      </div>
      <TimeFilter
        values={value.times}
        options={options?.timeSlots ?? []}
        disabled={options === undefined}
        onChange={(times) => onChange({ ...value, times })}
      />
      <Popover open={labelsOpen} onOpenChange={setLabelsOpen}>
        <PopoverTrigger asChild>
          <Button variant="outline" disabled={options === undefined}>
            <SlidersHorizontal data-icon="inline-start" />
            标签{value.labels.length ? ` · ${value.labels.length}` : ""}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="mison-label-popover" align="start" aria-label="筛选教师标签">
          <div className="mison-section-heading">
            <strong>筛选教师标签</strong>
            <Button
              variant="link"
              size="sm"
              disabled={!value.labels.length}
              onClick={() => onChange({ ...value, labels: [] })}
            >
              清空
            </Button>
          </div>
          {options?.labelGroups.length ? (
            options.labelGroups.map((group) => (
              <FieldSet key={group.id}>
                <FieldLegend variant="label">{group.name}</FieldLegend>
                <div className="mison-label-options">
                  {group.labels.map((label) => (
                    <Field key={label.id} orientation="horizontal">
                      <Checkbox
                        id={`${prefix}-${label.id}`}
                        checked={value.labels.includes(label.id)}
                        onCheckedChange={(checked) =>
                          onChange({
                            ...value,
                            labels:
                              checked === true
                                ? [...value.labels, label.id]
                                : value.labels.filter((id) => id !== label.id),
                          })
                        }
                      />
                      <FieldLabel htmlFor={`${prefix}-${label.id}`}>{label.name}</FieldLabel>
                    </Field>
                  ))}
                </div>
              </FieldSet>
            ))
          ) : (
            <Empty title="暂无可用标签" />
          )}
          <Button variant="outline" onClick={() => setLabelsOpen(false)}>
            完成
          </Button>
        </PopoverContent>
      </Popover>
      <Field orientation="horizontal" className="mison-favorites-field">
        <Switch
          id={`${prefix}-favorites`}
          className="after:-inset-y-3.5"
          checked={value.favoritesOnly}
          onCheckedChange={(checked) => onChange({ ...value, favoritesOnly: checked === true })}
        />
        <FieldLabel htmlFor={`${prefix}-favorites`}>仅看收藏</FieldLabel>
      </Field>
      <Button className="mison-reset" variant="ghost" onClick={onReset}>
        清空筛选
      </Button>
    </form>
  )
}
function TimeFilter({
  values,
  options,
  disabled,
  onChange,
}: {
  values: string[]
  options: string[]
  disabled: boolean
  onChange(values: string[]): void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          className="mison-time-trigger"
          aria-label="筛选时段"
          disabled={disabled}
        >
          <Clock3 data-icon="inline-start" />
          {values.length ? `已选 ${values.length} 个时段` : "全部时段"}
          <ChevronDown data-icon="inline-end" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="mison-time-popover" aria-label="选择上课时段">
        <div className="mison-section-heading">
          <strong>选择上课时段</strong>
          <Badge variant="secondary">可多选</Badge>
        </div>
        <Button
          variant={values.length ? "outline" : "secondary"}
          aria-pressed={!values.length}
          onClick={() => onChange([])}
        >
          全部时段
        </Button>
        <ScrollArea className="mison-time-scroll">
          <ToggleGroup
            type="multiple"
            variant="outline"
            value={values}
            onValueChange={(next) => onChange([...next].sort())}
            className="mison-time-grid"
            aria-label="可选时段"
          >
            {options.map((time) => (
              <ToggleGroupItem key={time} value={time} aria-label={time}>
                {time}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </ScrollArea>
        {!options.length ? <Empty title="暂无可用时段" /> : null}
        <Separator />
        <div className="mison-section-heading">
          <small>已选 {values.length} 个时段</small>
          <Button onClick={() => setOpen(false)}>完成</Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
export type TeacherListHandle = {
  pendingFavoriteRemoval(): Promise<unknown> | undefined
  prepareFavoriteRemoval(teacherId: string): void
}

export function TeacherList({
  ref,
  teachers,
  selectedId,
  expanded,
  total,
  loading,
  nextCursor,
  paginationKey,
  onMore,
  onBook,
  onProfile,
  onFavorite,
  favoriteBusy,
  animateFavorites,
}: {
  ref?: Ref<TeacherListHandle>
  teachers: Teacher[]
  selectedId: string | null
  expanded: boolean
  total: number | null
  loading: boolean
  nextCursor: string | null
  paginationKey: string
  onMore(): void
  onBook(teacher: Teacher): void
  onProfile(teacher: Teacher): void
  onFavorite(teacher: Teacher): void
  favoriteBusy: string | null
  animateFavorites: boolean
}) {
  const sentinel = useRef<HTMLDivElement>(null)
  const scrollport = useRef<HTMLDivElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const tail = useRef<HTMLDivElement>(null)
  const motionLayer = useRef<HTMLDivElement>(null)
  const running = useRef<ReturnType<typeof playFavoriteRemoval>>(null)
  const [removal, setRemoval] = useState<{
    teacherId: string
    scope: string
    total: number | null
    snapshot: NonNullable<ReturnType<typeof captureFavoriteRemoval>>
  } | null>(null)
  const scope = `${paginationKey}:${expanded}`
  const activeRemoval = animateFavorites && removal?.scope === scope ? removal : null
  const displayedTotal = activeRemoval ? activeRemoval.total : total
  const removalCommitted =
    !!activeRemoval && !teachers.some((teacher) => teacher.id === activeRemoval.teacherId)

  useImperativeHandle(ref, () => ({
    pendingFavoriteRemoval() {
      return running.current?.finished
    },
    prepareFavoriteRemoval(teacherId) {
      if (!animateFavorites || !scrollport.current || !grid.current) return
      const snapshot = captureFavoriteRemoval(scrollport.current, grid.current, teacherId)
      if (!snapshot) return
      running.current?.clear()
      running.current = null
      setRemoval({ teacherId, scope, total, snapshot })
    },
  }))
  useLayoutEffect(() => {
    if (tail.current) tail.current.style.height = ""
    setRemoval((current) => (animateFavorites && current?.scope === scope ? current : null))
  }, [scope, animateFavorites])
  const positions = useRef({ gallery: 0, sidebar: 0 })
  useLayoutEffect(() => {
    if (scrollport.current)
      scrollport.current.scrollTop = positions.current[expanded ? "sidebar" : "gallery"]
  }, [expanded])
  useLayoutEffect(() => {
    if (
      !activeRemoval ||
      !removalCommitted ||
      !scrollport.current ||
      !tail.current ||
      !motionLayer.current
    )
      return
    const motion = playFavoriteRemoval(
      activeRemoval.snapshot,
      scrollport.current,
      tail.current,
      motionLayer.current,
      expanded,
    )
    if (!motion) {
      setRemoval(null)
      return
    }
    running.current = motion
    void motion.finished.then(() => {
      if (running.current === motion) setRemoval(null)
    })
    return () => {
      motion.clear()
      if (running.current === motion) running.current = null
    }
  }, [activeRemoval, expanded, removalCommitted])
  const attempted = useRef<string | null>(null)
  useEffect(() => {
    attempted.current = null
  }, [paginationKey])
  useEffect(() => {
    const target = sentinel.current
    if (!target || !nextCursor || loading || activeRemoval) return
    // Pagination belongs to this list, including in sidebar mode.
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting) || attempted.current === nextCursor)
          return
        attempted.current = nextCursor
        onMore()
      },
      { root: scrollport.current, rootMargin: "160px" },
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [nextCursor, loading, onMore, expanded, paginationKey, activeRemoval])
  return (
    <section
      className={`mison-teachers${expanded ? " is-sidebar" : ""}`}
      aria-label="可约老师"
      aria-busy={loading}
    >
      <div className="mison-list-heading">
        <h2>可约老师{displayedTotal === null ? "" : ` · ${displayedTotal}`}</h2>
        {!expanded ? <p>选择老师，查看可约时段。</p> : null}
      </div>
      <div className="mison-teacher-viewport">
        <div
          ref={scrollport}
          className="mison-teacher-scroll"
          data-animate-favorites={animateFavorites || undefined}
          role="region"
          aria-label="老师列表"
          tabIndex={0}
          onScroll={(event) => {
            const viewport = event.currentTarget
            const motion = running.current
            if (motion && Math.abs(viewport.scrollTop - motion.scrollTop) > 1) {
              motion.clear()
              running.current = null
              setRemoval(null)
            }
            if (tail.current) releaseTeacherListTail(viewport, tail.current)
            positions.current[expanded ? "sidebar" : "gallery"] = viewport.scrollTop
          }}
        >
          <div ref={grid} className="mison-teacher-grid">
            {teachers.map((teacher) => (
              <Card
                key={teacher.id}
                size="sm"
                className="mison-teacher-card"
                data-teacher-id={teacher.id}
                data-selected={expanded && teacher.id === selectedId}
              >
                {expanded ? (
                  <Button
                    className="mison-sidebar-card-trigger"
                    variant="ghost"
                    aria-label={`查看${teacherName(teacher.name)}档期`}
                    aria-pressed={teacher.id === selectedId}
                    data-book-teacher={teacher.id}
                    onClick={() => onBook(teacher)}
                  />
                ) : null}
                <CardHeader className="mison-teacher-main">
                  {expanded ? (
                    <Avatar name={teacher.name} url={teacher.avatarUrl} compact />
                  ) : (
                    <Button
                      variant="ghost"
                      className={`mison-avatar-trigger rounded-full ${expanded ? "size-16" : "size-20"}`}
                      size="icon"
                      aria-label={`查看${teacherName(teacher.name)}档案`}
                      onClick={() => onProfile(teacher)}
                    >
                      <Avatar name={teacher.name} url={teacher.avatarUrl} large={!expanded} />
                    </Button>
                  )}
                  <div className="mison-teacher-copy">
                    <CardTitle>
                      {expanded ? (
                        teacher.name.replace(/\s*老师$/, "")
                      ) : (
                        <Button
                          variant="link"
                          className="h-auto p-0"
                          onClick={() => onProfile(teacher)}
                        >
                          {teacher.name.replace(/\s*老师$/, "")}
                        </Button>
                      )}
                    </CardTitle>
                    <div className="mison-tags">
                      {teacher.labels.slice(0, 3).map((label) => (
                        <Badge variant="secondary" key={label.id}>
                          {label.name}
                        </Badge>
                      ))}
                    </div>
                    <small className="mison-next-available">
                      {teacher.nextAvailable ? (
                        <>
                          最近可约：{dateLabel(teacher.nextAvailable.date)}{" "}
                          {teacher.nextAvailable.time}
                        </>
                      ) : (
                        "暂无可约时间"
                      )}
                    </small>
                  </div>
                  <CardAction>
                    <Button
                      variant="ghost"
                      className="mison-star"
                      size="icon-sm"
                      aria-label={`${teacher.favorite ? "取消收藏" : "收藏"}${teacher.name}`}
                      aria-pressed={teacher.favorite}
                      aria-busy={favoriteBusy === teacher.id || undefined}
                      aria-disabled={favoriteBusy === teacher.id || undefined}
                      disabled={teacher.favoriteAvailable === false}
                      onClick={() => {
                        if (!favoriteBusy) onFavorite(teacher)
                      }}
                    >
                      <Star
                        data-icon="inline-start"
                        fill={teacher.favorite ? "currentColor" : "none"}
                      />
                    </Button>
                  </CardAction>
                </CardHeader>
                {!expanded ? (
                  <CardFooter className="mison-card-footer">
                    <div className="mison-actions">
                      <Button
                        variant="link"
                        size="sm"
                        data-book-teacher={teacher.id}
                        onClick={() => onBook(teacher)}
                      >
                        预约
                      </Button>
                    </div>
                  </CardFooter>
                ) : null}
              </Card>
            ))}
          </div>
          {nextCursor ? (
            <div ref={sentinel} className="mison-load-more" role="status">
              {loading ? "正在加载更多老师…" : "滚动继续查看老师"}
            </div>
          ) : null}
          <div ref={tail} className="mison-teacher-tail" aria-hidden="true" />
        </div>
        <div ref={motionLayer} className="mison-teacher-motion" aria-hidden="true" inert />
      </div>
      {!teachers.length && !activeRemoval ? (
        <Empty
          title={loading ? "正在查找老师…" : nextCursor ? "继续查找匹配的老师" : "没有匹配的老师"}
        >
          <p>
            {loading
              ? "请稍候"
              : nextCursor
                ? "正在继续查询匹配的老师…"
                : "试试调整筛选条件或关闭仅看收藏。"}
          </p>
        </Empty>
      ) : null}
    </section>
  )
}
