import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
  type Ref,
} from "react"
import { ChevronDown, ChevronRight, ListTree, Loader2, Search } from "lucide-react"
import { SearchEmptyArt } from "./search-empty-art"
import { Skeleton } from "@shared/components/ui/skeleton"
import { Field, FieldGroup, FieldLabel } from "@shared/components/ui/field"
import { Input } from "@shared/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@shared/components/ui/toggle-group"
import { errorText, usePages, useResource, type LibraryApi } from "./api"
import {
  cartResultNotice,
  holdingChoices,
  unavailableCartMessage,
  VolumePicker,
  type CartOption,
} from "./detail"
import { bookPublication, groupBooks, libraryName, stockLabel } from "./library-model"
import { memberWriteError, type MemberOperations } from "./member-operations"
import type {
  Book,
  BookDetail,
  BookSelection,
  BookSummary,
  CartAction,
  CartAddResult,
  Category,
  FindQuery,
  Items,
  Library,
  MemberState,
  Pagination,
  SearchField,
  SearchQuery,
} from "./types"
import {
  Button,
  Cover,
  EmptyState,
  Loading,
  NativeSelect,
  Notice,
  Overlay,
  Retry,
  useScrollPosition,
} from "./ui"

export type OpenBook = (book: BookSelection, anchor: HTMLElement) => void
type CatalogProps = { api: LibraryApi; active: boolean; libraries: Library[]; openBook: OpenBook }

const initialFind: FindQuery = { classno: "A", keyword: "", sort: "new" }
const searchFields: { value: SearchField; label: string }[] = [
  { value: "all", label: "综合" },
  { value: "title", label: "书名" },
  { value: "author", label: "作者" },
  { value: "isbn", label: "ISBN" },
]

function editionAvailability(editions: Book[] | undefined, libraries?: Library[]) {
  if (!editions?.length) return <span>查看馆藏</span>
  return editions.map((edition) => (
    <span key={edition.libCode} data-available={(edition.canLoanCount ?? 0) > 0}>
      {libraries ? `${libraryName(libraries, edition.libCode, edition.place)} · ` : ""}
      {stockLabel(edition.canLoanCount)}
    </span>
  ))
}

export function BookCard({
  book,
  editions,
  libraries,
  arriveIndex,
  layout = "card",
  actions,
  onOpen,
}: {
  book: BookSummary
  editions?: Book[]
  libraries?: Library[]
  arriveIndex?: number
  layout?: "card" | "row"
  actions?: ReactNode
  onOpen: (anchor: HTMLButtonElement) => void
}) {
  const publication = bookPublication(book)
  const row = layout === "row"
  const motion =
    arriveIndex === undefined ? undefined : ({ "--zsd-arrive": String(arriveIndex) } as CSSProperties)
  const motionClass = arriveIndex === undefined ? "" : " zsd-book-arrive"
  if (row) {
    return (
      <article className={`zsd-book-row${motionClass}`} style={motion}>
        <Button
          className="zsd-book-row-open"
          variant="ghost"
          onClick={(event) => onOpen(event.currentTarget)}
          aria-label={`查看《${book.title || "未命名图书"}》馆藏`}
        >
          <Cover className="zsd-cart-cover" url={book.cover} />
          <span className="zsd-cart-copy">
            <strong>{book.title || "书名未提供"}</strong>
            {book.author && <span>{book.author}</span>}
            {publication && <span>{publication}</span>}
          </span>
        </Button>
        <div className="zsd-book-row-side">
          {!!editions?.length && (
            <div className="zsd-search-availability">
              {editions.map((edition) => (
                <span className="zsd-cart-stock" key={edition.libCode}>
                  {libraryName(libraries ?? [], edition.libCode, edition.place)} ·{" "}
                  {stockLabel(edition.canLoanCount)}
                </span>
              ))}
            </div>
          )}
          {actions}
        </div>
      </article>
    )
  }
  return (
    <Button
      className={`zsd-book-card${motionClass}`}
      style={motion}
      variant="outline"
      onClick={(event) => onOpen(event.currentTarget)}
      aria-label={`查看《${book.title || "未命名图书"}》馆藏`}
    >
      <Cover url={book.cover} />
      <span className="zsd-book-info">
        <strong className="zsd-book-title">{book.title || "书名未提供"}</strong>
        {book.author && <span className="zsd-book-meta">{book.author}</span>}
        {publication && <span className="zsd-book-meta">{publication}</span>}
        <span className="zsd-book-stock zsd-muted">{editionAvailability(editions, libraries)}</span>
      </span>
    </Button>
  )
}

function SearchCart({
  book,
  editions,
  libraryCodes,
  api,
  libraries,
  operations,
  notify,
}: {
  book: BookSummary
  editions?: Book[]
  libraryCodes?: string[]
  api: LibraryApi
  libraries: Library[]
  operations: MemberOperations
  notify: (message: string) => void
}) {
  const [preparing, setPreparing] = useState(false)
  const [picker, setPicker] = useState<{ groups: ReturnType<typeof holdingChoices>; anchor: HTMLElement }>()
  const [selected, setSelected] = useState<CartOption[]>([])
  const [error, setError] = useState<string>()
  const lock = useRef(false)
  const soldOut = !!editions?.length && editions.every((edition) => edition.canLoanCount === 0)

  async function add(items: CartAction[]) {
    if (!operations.canWrite("member/cart/add", { items })) return
    const result = await operations.write<CartAddResult>("member/cart/add", { items })
    if (!api.isCurrent()) return
    const notice = cartResultNotice(result, libraries)
    setError(notice.error ? notice.text : undefined)
    if (result.failed?.uncertain || !notice.error) {
      setSelected([])
      setPicker(undefined)
    }
    notify(notice.text)
  }

  async function prepare(anchor: HTMLButtonElement) {
    if (lock.current || preparing || soldOut || !operations.active || operations.busy) return
    lock.current = true
    setPreparing(true)
    setError(undefined)
    try {
      const [detail, state] = await Promise.all([
        api.post<BookDetail>("catalog/detail", {
          recordId: book.recordId,
          ...(libraryCodes?.length ? { libraryCodes } : {}),
          ...(book.catalogRef ? { catalogRef: book.catalogRef } : {}),
        }),
        api.get<MemberState>("member/state"),
      ])
      if (!api.isCurrent()) return
      const groups = holdingChoices(
        detail.holdings,
        book.recordId,
        state.cart,
        libraries,
        (code) => editions?.find((edition) => edition.libCode === code)?.catalogRef || book.catalogRef,
      )
      const free = groups.flatMap((group) => group.options).filter((option) => !option.reason)
      if (!free.length) {
        notify(unavailableCartMessage(groups))
        return
      }
      if (!free.some((option) => operations.canWrite("member/cart/add", { items: [option.item] }))) {
        notify("所选册次有操作待核对。")
        return
      }
      if (free.length === 1) await add([free[0].item])
      else {
        setSelected([])
        setPicker({ groups, anchor })
      }
    } catch (caught) {
      const text = memberWriteError(caught) || errorText(caught)
      if (api.isCurrent() && text) notify(text)
    } finally {
      lock.current = false
      if (api.isCurrent()) setPreparing(false)
    }
  }

  return (
    <>
      <Button
        className="zsd-book-row-action zsd-search-add"
        variant="outline"
        disabled={soldOut || preparing || !operations.active || operations.busy}
        aria-busy={preparing || undefined}
        onClick={(event) => void prepare(event.currentTarget)}
      >
        <span className="zsd-search-add-label">加入借书车</span>
        {preparing && (
          <span className="zsd-book-row-action-mask">
            <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />
          </span>
        )}
      </Button>
      {picker && (
        <VolumePicker
          groups={picker.groups.filter((group) => group.options.length)}
          selected={selected}
          setSelected={setSelected}
          returnFocus={picker.anchor}
          operations={operations}
          onClose={() => {
            setSelected([])
            setPicker(undefined)
            setError(undefined)
          }}
          error={error}
          onConfirm={(items) => void add(items).catch((caught) => {
            const text = memberWriteError(caught)
            if (api.isCurrent() && text) {
              setError(text)
              notify(text)
            }
          })}
        />
      )}
    </>
  )
}

const SKELETON_COUNT = 9

function useSequentialArrival(keys: readonly string[]) {
  const state = useRef({ previous: [] as readonly string[], batch: new Map<string, number>() })
  const previous = state.current.previous
  const extended =
    keys.length >= previous.length && previous.every((key, index) => keys[index] === key)
  if (!extended) state.current.batch = new Map()
  const start = extended ? previous.length : 0
  keys.slice(start).forEach((key, index) => {
    if (!state.current.batch.has(key)) state.current.batch.set(key, index)
  })
  state.current.previous = keys
  return state.current.batch
}

export function BookListSkeleton({
  rows = false,
  label = "正在加载…",
}: { rows?: boolean; label?: string }) {
  return (
    <div
      className={rows ? "zsd-cart-group zsd-cart-list" : "zsd-book-grid"}
      role="status"
      aria-busy="true"
      aria-label={label}
    >
      {Array.from({ length: SKELETON_COUNT }, (_, index) => (
        <div className={rows ? "zsd-book-row" : "zsd-book-skeleton"} key={index} aria-hidden="true">
          <Skeleton className={rows ? "zsd-cart-skeleton-cover" : "zsd-skeleton-cover"} />
          <span className={rows ? "zsd-cart-copy" : "zsd-book-info"}>
            <Skeleton className="zsd-skeleton-line" />
            <Skeleton className="zsd-skeleton-line" />
            <Skeleton className="zsd-skeleton-line" />
          </span>
          {rows && (
            <span className="zsd-book-row-side">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-11 w-24" />
            </span>
          )}
        </div>
      ))}
    </div>
  )
}

export function Pager({
  pagination,
  error,
  loading,
  retry,
  next,
  footerRef,
  skeleton = false,
}: {
  pagination?: Pagination
  error?: string
  loading: boolean
  retry: () => void
  next: () => void
  footerRef?: Ref<HTMLDivElement>
  skeleton?: boolean
}) {
  if (error) return <Retry message={error} onRetry={retry} />
  if (loading) {
    return skeleton ? null : <Loading label={pagination ? "正在加载下一页…" : "正在加载…"} />
  }
  if (!pagination?.hasNextPage) return null
  return (
    <div className="zsd-pagination" ref={footerRef}>
      <Button variant="outline" onClick={next}>
        加载更多
      </Button>
      <span className="zsd-muted">
        第 {pagination.page} / {pagination.pages} 页
      </span>
    </div>
  )
}

type TreeProps = {
  categories: Category[]
  selected: string
  expanded: Set<string>
  select: (category: Category) => void
  toggle: (id: string) => void
}

function TreeBranches({ categories, selected, expanded, select, toggle }: TreeProps) {
  return (
    <ul className="zsd-tree">
      {categories.map((category) => {
        const open = expanded.has(category.id)
        const Chevron = open ? ChevronDown : ChevronRight
        return (
          <li key={category.id}>
            <div className="zsd-tree-row">
              <Button
                variant="sidebar-navigation"
                aria-current={selected === category.code ? "page" : undefined}
                onClick={() => select(category)}
              >
                {category.name}
              </Button>
              {!!category.children?.length && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`${open ? "收起" : "展开"}${category.name}`}
                  aria-expanded={open}
                  onClick={() => toggle(category.id)}
                >
                  <Chevron />
                </Button>
              )}
            </div>
            {open && !!category.children?.length && (
              <TreeBranches
                categories={category.children}
                selected={selected}
                expanded={expanded}
                select={select}
                toggle={toggle}
              />
            )}
          </li>
        )
      })}
    </ul>
  )
}

export function FindPane({ api, active, openBook }: Omit<CatalogProps, "libraries">) {
  const loadCategories = useCallback(() => api.get<Items<Category>>("catalog/categories"), [api])
  const categories = useResource(loadCategories, active)
  const [keyword, setKeyword] = useState("")
  const [category, setCategory] = useState<Category>()
  const [sort, setSort] = useState<FindQuery["sort"]>("new")
  const [expanded, setExpanded] = useState(new Set<string>())
  const [picker, setPicker] = useState<HTMLElement>()
  const pages = usePages<Book, FindQuery>(api, "catalog/find", active, initialFind)
  const scroll = useScrollPosition(active)
  const { ref, onScroll } = scroll
  const footer = useRef<HTMLDivElement>(null)
  const lastAutoPage = useRef<{ query: FindQuery; recordCount: number }>(undefined)
  const inputId = useId()
  const records = useMemo(
    () => [
      ...new Map(
        pages.items.map((book) => [JSON.stringify([book.recordId, book.libCode]), book]),
      ).values(),
    ],
    [pages.items],
  )
  const arrival = useSequentialArrival(
    records.map((book) => JSON.stringify([book.recordId, book.libCode])),
  )
  const selectedCode = category?.code ?? initialFind.classno
  const categoryName =
    category?.name ??
    categories.data?.items.find((item) => item.code === selectedCode)?.name ??
    "A 类"
  const { error, loading, next, pagination, query } = pages
  const hasNextPage = pagination?.hasNextPage
  const recordCount = records.length

  useEffect(() => {
    const root = ref.current
    const target = footer.current
    if (!active || loading || error || !hasNextPage || !query || !root || !target) return
    // If a page only repeats existing books, leave the next attempt to the reader.
    const previous = lastAutoPage.current
    if (previous?.query === query && previous.recordCount === recordCount) return

    let pending = true
    const prefetch = () => {
      if (!pending) return
      // One screen, and at least five rows, so the next page is underway before the end.
      const ahead = Math.max(720, root.clientHeight)
      const gap = target.getBoundingClientRect().top - root.getBoundingClientRect().bottom
      if (gap > ahead) return
      pending = false
      lastAutoPage.current = { query, recordCount }
      next()
    }
    prefetch()
    root.addEventListener("scroll", prefetch, { passive: true })
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(prefetch)
    observer?.observe(root)
    return () => {
      pending = false
      root.removeEventListener("scroll", prefetch)
      observer?.disconnect()
    }
  }, [active, error, hasNextPage, loading, next, query, recordCount, ref])

  function submit(classno = selectedCode, order = sort) {
    scroll.reset()
    void pages.submit({ classno, keyword: keyword.trim(), sort: order })
  }

  function resetFind() {
    setKeyword("")
    setCategory(undefined)
    setSort("new")
    setExpanded(new Set())
    setPicker(undefined)
    lastAutoPage.current = undefined
    scroll.reset()
    void pages.submit(initialFind)
  }

  function select(next: Category) {
    setCategory(next)
    if (next.children.length) {
      setExpanded((previous) => new Set(previous).add(next.id))
    }
    setPicker(undefined)
    submit(next.code)
  }

  function toggle(id: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const tree = (
    <>
      <TreeBranches
        categories={categories.data?.items ?? []}
        selected={selectedCode}
        expanded={expanded}
        select={select}
        toggle={toggle}
      />
      {categories.loading && !categories.data && <Loading label="正在读取分类…" />}
      {categories.error && <Retry message={categories.error} onRetry={categories.refresh} />}
    </>
  )

  return (
    <div className="zsd-find">
      <nav className="zsd-categories" aria-label="图书分类">
        <h2>图书分类</h2>
        {tree}
      </nav>
      <div className="zsd-pane">
        <div className="zsd-catalog-tools">
          <Button
            className="zsd-category-trigger"
            variant="outline"
            aria-haspopup="dialog"
            aria-label={`图书分类，当前${categoryName}`}
            onClick={(event) => setPicker(event.currentTarget)}
          >
            <ListTree data-icon="inline-start" />
            图书分类
            <ChevronDown data-icon="inline-end" />
          </Button>
          <div className="zsd-find-controls">
            <form
              role="search"
              aria-label="分类内找书"
              onSubmit={(event) => {
                event.preventDefault()
                submit()
              }}
            >
              <FieldGroup className="zsd-find-fields">
                <Field className="zsd-keyword">
                  <FieldLabel className="sr-only" htmlFor={inputId}>
                    分类内搜索词
                  </FieldLabel>
                  <Input
                    id={inputId}
                    type="search"
                    value={keyword}
                    maxLength={100}
                    placeholder="在当前分类中搜索"
                    onChange={(event) => setKeyword(event.target.value)}
                  />
                </Field>
                <div className="zsd-search-actions">
                  <Button className="zsd-search-submit" type="submit">
                    <Search data-icon="inline-start" />
                    搜索
                  </Button>
                  <Button type="button" variant="outline" onClick={resetFind}>
                    重置
                  </Button>
                </div>
              </FieldGroup>
            </form>
            <ToggleGroup
              aria-label="排序方式"
              type="single"
              variant="outline"
              spacing={0}
              value={sort}
              onValueChange={(value) => {
                if (value === "new" || value === "hot") {
                  setSort(value)
                  submit(undefined, value)
                }
              }}
            >
              <ToggleGroupItem value="new">最新</ToggleGroupItem>
              <ToggleGroupItem value="hot">最热</ToggleGroupItem>
            </ToggleGroup>
          </div>
        </div>
        <div className="zsd-scroll zsd-results zsd-find-results" ref={ref} onScroll={onScroll}>
          {pages.pagination && (
            <p className="zsd-result-count" role="status">
              共 {pages.pagination.total} 条馆藏记录
            </p>
          )}
          {pages.pagination && !records.length && (
            <EmptyState
            className="zsd-illustrated-empty"
            title="没有找到图书"
            description="试试其他关键词或分类。"
            media={<SearchEmptyArt />}
          />
          )}
          {pages.loading && !records.length && !error ? (
            <BookListSkeleton />
          ) : (
            <div className="zsd-book-grid">
              {records.map((book) => {
                const key = JSON.stringify([book.recordId, book.libCode])
                return (
                  <BookCard
                    key={key}
                    book={book}
                    editions={[book]}
                    arriveIndex={arrival.get(key)}
                    onOpen={(anchor) =>
                      openBook(
                        {
                          book,
                          editions: [book],
                          libraryCodes: [book.libCode],
                          sourceQuery: book.sourceQuery,
                        },
                        anchor,
                      )
                    }
                  />
                )
              })}
            </div>
          )}
          <Pager {...pages} skeleton={!records.length} footerRef={footer} />
        </div>
      </div>
      {picker && (
        <Overlay
          title="图书分类"
          side="left"
          onClose={() => setPicker(undefined)}
          returnFocus={picker}
        >
          {tree}
        </Overlay>
      )}
    </div>
  )
}

export function SearchPane({
  api,
  active,
  libraries,
  openBook,
  libraryError,
  librariesLoading,
  reloadLibraries,
  operations,
  notify,
}: CatalogProps & {
  libraryError?: string
  librariesLoading: boolean
  reloadLibraries: () => void
  operations: MemberOperations
  notify: (message: string) => void
}) {
  const [keyword, setKeyword] = useState("")
  const [field, setField] = useState<SearchField>("all")
  const [library, setLibrary] = useState("all")
  const pages = usePages<Book, SearchQuery>(api, "catalog/search", active, undefined, 10)
  const scroll = useScrollPosition(active)
  const { ref, onScroll } = scroll
  const footer = useRef<HTMLDivElement>(null)
  const lastAutoPage = useRef<{ query: SearchQuery; recordCount: number }>(undefined)
  const inputId = useId()
  const records = useMemo(() => groupBooks(pages.items), [pages.items])
  const arrival = useSequentialArrival(records.map((editions) => editions[0].recordId))
  const codes = libraries
    .filter((item) => item.available !== false && (library === "all" || library === item.code))
    .map((item) => item.code)

  const { error, loading, next, pagination, query } = pages
  const hasNextPage = pagination?.hasNextPage
  const recordCount = records.length

  useEffect(() => {
    const root = ref.current
    const target = footer.current
    if (!active || loading || error || !hasNextPage || !query || !root || !target) return
    const previous = lastAutoPage.current
    if (previous?.query === query && previous.recordCount === recordCount) return

    let pending = true
    const prefetch = () => {
      if (!pending) return
      const ahead = Math.max(720, root.clientHeight)
      const gap = target.getBoundingClientRect().top - root.getBoundingClientRect().bottom
      if (gap > ahead) return
      pending = false
      lastAutoPage.current = { query, recordCount }
      next()
    }
    prefetch()
    root.addEventListener("scroll", prefetch, { passive: true })
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(prefetch)
    observer?.observe(root)
    return () => {
      pending = false
      root.removeEventListener("scroll", prefetch)
      observer?.disconnect()
    }
  }, [active, error, hasNextPage, loading, next, query, recordCount, ref])

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!keyword.trim() || !codes.length || libraryError) return
    scroll.reset()
    void pages.submit({ keyword: keyword.trim(), field, libraryCodes: codes })
  }

  function resetSearch() {
    setKeyword("")
    setField("all")
    setLibrary("all")
    lastAutoPage.current = undefined
    scroll.reset()
    pages.reset()
  }

  return (
    <div className="zsd-pane">
      <div className="zsd-catalog-tools">
        <form role="search" aria-label="全库搜索" onSubmit={search}>
          <FieldGroup className="zsd-search-fields">
            <Field>
              <FieldLabel htmlFor={inputId}>关键词</FieldLabel>
              <Input
                id={inputId}
                type="search"
                value={keyword}
                maxLength={100}
                required
                placeholder="书名、作者或 ISBN"
                onChange={(event) => setKeyword(event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={inputId + "-field"}>搜索范围</FieldLabel>
              <NativeSelect
                id={inputId + "-field"}
                value={field}
                onChange={(event) => setField(event.target.value as SearchField)}
              >
                {searchFields.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor={inputId + "-library"}>书库</FieldLabel>
              <NativeSelect
                id={inputId + "-library"}
                value={library}
                disabled={!!libraryError || librariesLoading}
                onChange={(event) => setLibrary(event.target.value)}
              >
                <option value="all">全部书库</option>
                {libraries.map((item) => (
                  <option key={item.code} value={item.code} disabled={item.available === false}>
                    {item.name}
                    {item.available === false ? "（暂不可用）" : ""}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <div className="zsd-search-actions">
              <Button type="button" variant="outline" onClick={resetSearch}>
                重置
              </Button>
              <Button
                className="zsd-search-submit"
                type="submit"
                disabled={!keyword.trim() || !codes.length || !!libraryError || librariesLoading}
              >
                <Search data-icon="inline-start" />
                搜索
              </Button>
            </div>
          </FieldGroup>
        </form>
        {libraryError && <Retry message={libraryError} onRetry={reloadLibraries} />}
        {librariesLoading && !libraries.length && <Loading label="正在读取书库…" />}
        {!libraryError && !librariesLoading && !codes.length && (
          <Notice>当前选择的书库暂不可用。</Notice>
        )}
      </div>
      <div className="zsd-scroll zsd-results" ref={ref} onScroll={onScroll}>
        {!pages.query && (
          <EmptyState
            className="zsd-illustrated-empty"
            title="搜索图书"
            description="可按书名、作者或 ISBN 查找馆藏。"
            media={<SearchEmptyArt />}
          />
        )}
        {pages.pagination && (
          <p className="zsd-result-count" role="status">
            已显示 {records.length} 种图书 · 共 {pages.pagination.total} 条馆藏记录
          </p>
        )}
        {pages.pagination && !records.length && (
          <EmptyState
            title="没有匹配的图书"
            description="试试其他关键词、搜索范围或书库。"
            icon={Search}
          />
        )}
        {pages.loading && !records.length && !pages.error ? (
          <BookListSkeleton rows />
        ) : records.length ? (
          <div className="zsd-cart-group zsd-cart-list zsd-search-list">
            {records.map((editions) => (
              <BookCard
                key={editions[0].recordId}
                book={editions[0]}
                editions={editions}
                libraries={libraries}
                layout="row"
                arriveIndex={arrival.get(editions[0].recordId)}
                actions={
                  <SearchCart
                    book={editions[0]}
                    editions={editions}
                    libraryCodes={pages.query?.libraryCodes}
                    api={api}
                    libraries={libraries}
                    operations={operations}
                    notify={notify}
                  />
                }
                onOpen={(anchor) =>
                  openBook(
                    {
                      book: editions[0],
                      editions,
                      libraryCodes: pages.query?.libraryCodes,
                    },
                    anchor,
                  )
                }
              />
            ))}
          </div>
        ) : null}
        <Pager {...pages} skeleton={!records.length} footerRef={footer} />
      </div>
    </div>
  )
}
