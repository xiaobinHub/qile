import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { Loader2 } from "lucide-react"
import { Skeleton } from "@shared/components/ui/skeleton"
import { RequestError, useResource, type LibraryApi } from "./api"
import { bookPublication, cartItem, cartKey, cartUnavailable, displayVolume, groupCart, loanLabel } from "./library-model"
import { memberWriteError, type MemberOperations } from "./member-operations"
import type { Receipts } from "./receipts"
import { MAX_BORROW, type CartEntry, type CartKey, type Items, type Library, type MemberState } from "./types"
import {
  Button,
  CheckRow,
  Cover,
  PersonalEmptyState,
  Notice,
  Retry,
  useScrollPosition,
} from "./ui"

type CartRow = CartEntry & { rowRef: string }
const volumeKey = ({ book, volume }: CartRow) => JSON.stringify([book.recordId, volume])
const SKELETON_ROWS = 5

function useInitialArrival(keys: readonly string[]) {
  const state = useRef({ ready: false, batch: new Map<string, number>() })
  if (!state.current.ready && keys.length) {
    keys.forEach((key, index) => state.current.batch.set(key, index))
    state.current.ready = true
  }
  return state.current.batch
}

function CartListSkeleton() {
  return (
    <div className="zsd-cart-group" role="status" aria-busy="true" aria-label="正在读取借书车">
      <div className="zsd-cart-group-head">
        <Skeleton className="zsd-cart-skeleton-mark" />
        <Skeleton className="zsd-cart-skeleton-title" />
      </div>
      <div className="zsd-cart-list">
        {Array.from({ length: SKELETON_ROWS }, (_, index) => (
          <div
            className="zsd-cart-row zsd-book-arrive"
            key={index}
            style={{ "--zsd-arrive": String(index) } as CSSProperties}
            aria-hidden="true"
          >
            <Skeleton className="zsd-cart-skeleton-mark" />
            <Skeleton className="zsd-cart-skeleton-cover" />
            <span className="zsd-cart-copy">
              <Skeleton className="zsd-skeleton-line" />
              <Skeleton className="zsd-skeleton-line" />
              <Skeleton className="zsd-skeleton-line" />
            </span>
            <span className="zsd-cart-side">
              <Skeleton className="zsd-cart-skeleton-action" />
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function CartBookCopy({ entry, children }: { entry: CartEntry; children?: ReactNode }) {
  const { book } = entry
  const volume = entry.volumeLabel || displayVolume(entry.volume)
  const publication = bookPublication(book)
  return (
    <div className="zsd-cart-copy">
      <h4>
        {book.title || "书名未提供"}
        {volume && volume !== "全册" && <span className="zsd-cart-volume"> · {volume}</span>}
      </h4>
      {book.author && <span>{book.author}</span>}
      {publication && <span>{publication}</span>}
      {children}
    </div>
  )
}

export function LibraryMark() {
  return (
    <svg viewBox="0 0 1024 1024" aria-hidden="true">
      <path
        fill="currentColor"
        d="M512.16732 632.805229c64.25098 0 116.789542-52.203922 116.789543-116.789543s-52.538562-116.789542-116.789543-116.789542-116.789542 52.538562-116.789542 116.789542 52.538562 116.789542 116.789542 116.789543m0-188.737255c39.487582 0 71.613072 32.12549 71.613072 71.613072s-32.12549 71.613072-71.613072 71.613072-71.613072-32.12549-71.613072-71.613072 32.12549-71.613072 71.613072-71.613072M177.861438 750.598693h52.538562v77.636601H177.861438zM177.861438 871.069281h52.538562v77.636601H177.861438zM793.265359 750.598693h52.538563v77.636601h-52.538563zM793.265359 871.069281h52.538563v77.636601h-52.538563zM988.695425 514.677124h-253.322876v-121.47451l46.849673 24.094118c3.681046 2.007843 8.031373 3.011765 12.047059 3.011765 9.369935 0 18.739869-5.354248 23.424837-14.054902 6.69281-12.71634 1.673203-28.779085-11.377778-35.471896l-266.373856-137.871895-2.342484-3.681046c0-1.673203 0.669281-3.346405 0.669281-5.354248V182.713725l150.253595-60.569934s3.011765-1.338562 4.350327-2.342484c2.007843-1.338562 3.681046-2.677124 5.019607-4.350327 0.334641-0.334641 0.669281-1.003922 1.003922-1.338562 1.338562-1.673203 2.677124-3.681046 3.681046-6.023529s0-1.003922 0.33464-1.673203c0-1.003922 0.669281-2.007843 1.003922-3.346405v-2.342484-2.677124-2.677124-2.677124c0-1.003922-0.669281-2.007843-0.669281-3.011765 0-0.669281 0-1.003922-0.669281-1.673202-0.669281-1.338562-1.003922-2.342484-1.673203-3.681046 0 0 0-0.669281-0.669281-1.003922a28.611765 28.611765 0 0 0-6.35817-6.35817c-0.334641 0-0.669281-0.669281-1.003921-0.669281-0.334641 0-1.003922-0.669281-1.673203-1.003921-1.003922-0.669281-2.007843-1.003922-3.011765-1.673203L523.210458 6.023529a26.035033 26.035033 0 0 0-29.113726 6.35817 25.76732 25.76732 0 0 0-8.700654 19.409151v192.08366c0 2.007843 0 4.015686 0.669281 5.688889l-2.007843 3.011764-266.373856 137.537255c-12.71634 6.69281-18.070588 22.420915-11.377778 35.471896 4.684967 9.035294 13.720261 14.054902 23.424837 14.054902 4.015686 0 8.031373-1.003922 12.047059-3.011765l46.849673-24.428758v121.47451H35.304575c-14.389542 0-26.436601 11.712418-26.436601 26.436601v105.746405c0 14.724183 11.712418 26.436601 26.436601 26.436601h30.117647v318.912419c0 12.047059 8.031373 21.751634 19.07451 24.763398 2.677124 1.673203 5.688889 3.011765 9.035294 3.011765h838.943791c3.681046 0 6.69281-1.338562 9.704575-3.346405 9.704575-3.681046 16.732026-13.05098 16.732026-24.428758v-319.247059h30.117647c14.724183 0 26.436601-11.712418 26.436602-26.436601v-105.746406a26.436601 26.436601 0 0 0-26.436602-26.10196M537.934641 68.935948l70.274509 28.444444-70.274509 28.444445v-56.888889z m-26.101961 208.815686l170.666666 88.345098v618.081046h-72.616993v-163.639216c0-5.688889-1.673203-10.708497-4.684967-14.724183a26.704314 26.704314 0 0 0-22.755556-13.05098h-141.887582c-14.389542 0-26.436601 11.712418-26.436601 26.436601v165.312418h-72.616993V366.096732l170.332026-88.010457z m45.511111 706.426144h-90.352941v-138.875817h90.352941v138.875817zM61.741176 567.215686h226.216994v53.207843H61.741176v-53.207843z m227.220916 416.962092H117.960784v-310.881046h171.001308v310.881046z m617.077124 0h-170.666667v-311.215686h170.666667v311.215686z m56.219608-363.754249h-226.551634v-53.207843h226.551634v53.207843z"
      />
    </svg>
  )
}


export function CartPane({
  api,
  active,
  libraries,
  operations,
  receipts,
  notify,
  onCheckout,
}: {
  api: LibraryApi
  active: boolean
  libraries: Library[]
  operations: MemberOperations
  receipts: Receipts
  notify: (message: string) => void
  onCheckout: (items: CartKey[], anchor: HTMLElement) => void
}) {
  const read = useCallback(
    async () => {
      const result = await api.get<Items<CartRow>>("member/cart")
      const refs = result.items.map((entry) => entry.rowRef)
      if (refs.some((ref) => typeof ref !== "string" || !ref) || new Set(refs).size !== refs.length)
        throw new RequestError("借书车行标识缺失或重复，请刷新后重试。", "INVALID_RESPONSE")
      return result
    },
    [api, operations.revision],
  )
  const resource = useResource(read, active)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [error, setError] = useState("")
  const [limitNotice, setLimitNotice] = useState(false)
  const [removingKey, setRemovingKey] = useState("")
  const [gone, setGone] = useState<Set<string>>(() => new Set())
  const orderRef = useRef<string[]>([])
  const hiddenAgainst = useRef<CartRow[] | undefined>(undefined)
  const { ref, onScroll } = useScrollPosition(active)
  const entries = resource.data?.items
  const visibleEntries = useMemo(() => {
    const list = (entries ?? []).filter((entry) => !gone.has(entry.rowRef))
    const byKey = new Map(list.map((entry) => [entry.rowRef, entry] as const))
    const kept = orderRef.current.flatMap((key) => {
      const entry = byKey.get(key)
      return entry ? [entry] : []
    })
    const seen = new Set(kept.map((entry) => entry.rowRef))
    const fresh = list.filter((entry) => !seen.has(entry.rowRef))
    const next = [...kept, ...fresh]
    orderRef.current = next.map((entry) => entry.rowRef)
    return next
  }, [entries, gone])
  const groups = groupCart(visibleEntries, libraries).map((group) => ({
    ...group,
    items: [...group.items].sort(
      (left, right) => Number(!!cartUnavailable(left)) - Number(!!cartUnavailable(right)),
    ),
  }))
  const arrival = useInitialArrival(
    groups.flatMap((group) => group.items.map((entry) => entry.rowRef)),
  )
  const eligible = useMemo(
    () =>
      new Map(
        visibleEntries
          .filter((entry) => !cartUnavailable(entry))
          .map((entry) => [entry.rowRef, entry]),
      ),
    [visibleEntries],
  )
  const chosen = [...selected].flatMap((key) => {
    const item = eligible.get(key)
    return item ? [item] : []
  })
  const chosenItems = chosen.map(cartItem)
  const writable = active && !resource.loading && !resource.error
  const canSelect = writable
  const removeReady = active && !!entries && !resource.error

  useEffect(() => {
    if (entries)
      setSelected((previous) => {
        const next = new Set([...previous].filter((key) => eligible.has(key)))
        return next.size === previous.size ? previous : next
      })
  }, [entries, eligible])

  useEffect(() => {
    if (!entries || resource.loading || !gone.size || entries === hiddenAgainst.current) return
    hiddenAgainst.current = undefined
    setGone(new Set())
  }, [entries, resource.loading, gone])

  function toggleMany(candidates: CartRow[], check: boolean) {
    const next = new Set(chosen.map((entry) => entry.rowRef))
    const volumes = new Set(chosen.map(volumeKey))
    let capped = false
    for (const item of candidates) {
      const key = item.rowRef
      if (!check) next.delete(key)
      else if (!volumes.has(volumeKey(item))) {
        if (next.size >= MAX_BORROW) capped = true
        else {
          next.add(key)
          volumes.add(volumeKey(item))
        }
      }
    }
    setSelected(next)
    setLimitNotice(capped)
  }

  function toggleOne(item: CartRow, check: boolean) {
    const next = new Set(
      chosen.filter((previous) => volumeKey(previous) !== volumeKey(item)).map((entry) => entry.rowRef),
    )
    if (check && next.size >= MAX_BORROW) {
      setLimitNotice(true)
      return
    }
    if (check) next.add(item.rowRef)
    setSelected(next)
    setLimitNotice(false)
  }

  function checkGroup(candidates: CartRow[]): boolean | "indeterminate" {
    const current = candidates.filter((item) => selected.has(item.rowRef)).length
    if (!current) return false
    return current === candidates.length ? true : "indeterminate"
  }

  async function remove(entry: CartRow) {
    const key = entry.rowRef
    const item = { ...cartItem(entry), rowRef: key }
    if (removingKey || !operations.canWrite("member/cart/remove", item)) return
    setRemovingKey(key)
    setError("")
    try {
      const response = await operations.write<{ state?: MemberState }>("member/cart/remove", item)
      if (!api.isCurrent()) return
      const readded = response.state?.cart.some((row) => cartKey(row) === cartKey(item))
      hiddenAgainst.current = entries
      setGone((previous) => new Set(previous).add(key))
      setSelected((previous) => {
        if (!previous.has(key)) return previous
        const next = new Set(previous)
        next.delete(key)
        return next
      })
      notify(readded ? "原借书车记录已移出，这一册已重新加入。" : "已移出借书车。")
    } catch (cause) {
      if (api.isCurrent()) {
        setError(memberWriteError(cause))
        if (cause instanceof RequestError && cause.code === "CART_ROW_CHANGED") resource.refresh()
      }
    } finally {
      if (api.isCurrent()) setRemovingKey("")
    }
  }

  return (
    <div className="zsd-pane">
      <div className="zsd-scroll zsd-personal-content" ref={ref} onScroll={onScroll}>
        <div className="zsd-section-copy">
          <h2>借书车</h2>
        </div>
        {resource.loading && !entries && <CartListSkeleton />}
        {resource.error && <Retry message={resource.error} onRetry={resource.refresh} />}
        {error && <Notice error>{error}</Notice>}
        {limitNotice && <Notice>每单最多选择 {MAX_BORROW} 册。</Notice>}
        {entries && !visibleEntries.length && (
          <PersonalEmptyState
            title="借书车是空的"
            description="可在馆藏详情中选择书库与册次加入借书车。"
          />
        )}
        {groups.map((group) => {
          const items = group.items
          const groupEligible = items.filter(
            (entry) => !cartUnavailable(entry) && operations.canCheckout([cartItem(entry)]),
          )
          return (
            <section className="zsd-cart-group" key={group.code}>
              <div className="zsd-cart-group-head">
                <CheckRow
                  className="zsd-cart-check zsd-check-icon"
                  checked={checkGroup(groupEligible)}
                  disabled={!canSelect || !groupEligible.length}
                  aria-label={`全选${group.name}可借图书`}
                  onCheckedChange={(check) => toggleMany(groupEligible, check === true)}
                >
                  <span className="zsd-sr-only">全选{group.name}可借图书</span>
                </CheckRow>
                <span className="zsd-cart-library-icon">
                  <LibraryMark />
                </span>
                <h3>{group.name}</h3>
                <span className="zsd-cart-count">{group.items.length} 册</span>
              </div>
              <div className="zsd-cart-list">
                {items.map((entry) => {
                  const item = cartItem(entry)
                  const key = entry.rowRef
                  const unavailable = cartUnavailable(entry)
                  const label = entry.volumeLabel || entry.volume
                  const book = entry.book
                  const conflict = chosen.find(
                    (choice) => volumeKey(choice) === volumeKey(entry) && choice.rowRef !== key,
                  )
                  const arriveIndex = arrival.get(key)
                  const removing = removingKey === key
                  const rowClass = [
                    "zsd-cart-row",
                    arriveIndex === undefined ? "" : "zsd-book-arrive",
                    selected.has(key) ? "is-selected" : "",
                    unavailable ? "is-unavailable" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")
                  return (
                    <article
                      key={key}
                      className={rowClass}
                      style={
                        arriveIndex === undefined
                          ? undefined
                          : ({ "--zsd-arrive": String(arriveIndex) } as CSSProperties)
                      }
                    >
                      <CheckRow
                        className="zsd-cart-check zsd-check-icon"
                        checked={selected.has(key)}
                        disabled={!canSelect || !!unavailable || (!selected.has(key) && !operations.canCheckout([item]))}
                        aria-label={`${book.title} ${label} ${group.name}`}
                        onCheckedChange={(check) => toggleOne(entry, check === true)}
                      >
                        <span className="zsd-sr-only">
                          {book.title} {label}
                        </span>
                      </CheckRow>
                      <Cover className="zsd-cart-cover" url={book.cover} />
                      <CartBookCopy entry={entry}>
                        {!unavailable && conflict && <span>已选其他书库的同册</span>}
                      </CartBookCopy>
                      <div className="zsd-cart-side">
                        <span className="zsd-cart-stock">
                          {unavailable || loanLabel(book.canLoanCount)}
                        </span>
                        <Button
                          variant="outline"
                          className="zsd-cart-remove"
                          aria-label={`从借书车删除《${book.title}》${label}`}
                          aria-busy={removing || undefined}
                          disabled={removing || !removeReady || !operations.canWrite("member/cart/remove", item)}
                          onClick={() => void remove(entry)}
                        >
                          <span>删除</span>
                          {removing && (
                            <span className="zsd-cart-remove-mask">
                              <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />
                            </span>
                          )}
                        </Button>
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>
      {!!visibleEntries.length && (
        <div className="zsd-cart-footer">
          <span aria-live="polite">
            已选 <strong>{chosen.length}</strong> / {MAX_BORROW} 册
          </span>
          {!!chosen.length && (
            <Button
              variant="ghost"
              onClick={() => {
                setSelected(new Set())
                setLimitNotice(false)
              }}
            >
              清空选择
            </Button>
          )}
          <Button
            disabled={!chosen.length || !canSelect || !operations.canCheckout(chosenItems)}
            onClick={(event) => onCheckout(chosenItems, event.currentTarget)}
          >
            确认借书
          </Button>
        </div>
      )}
    </div>
  )
}
