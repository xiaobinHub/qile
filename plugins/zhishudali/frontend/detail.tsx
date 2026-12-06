import { useCallback, useId, useState } from "react"
import { FieldLegend, FieldSet } from "@shared/components/ui/field"
import { useResource, type LibraryApi } from "./api"
import { cartKey, libraryName } from "./library-model"
import { memberWriteError, OperationNotice, type MemberOperations } from "./member-operations"
import type {
  BookDetail,
  BookSelection,
  CartAction,
  CartAddResult,
  FavoriteResult,
  Library,
  MemberState,
} from "./types"
import { Button, CheckRow, Cover, Notice, Overlay, Retry } from "./ui"

const MAX_BATCH_ADD = 40
export type CartOption = {
  item: CartAction
  volumeLabel: string
  exclusiveKey?: string
  reason?: string
}
type Option = CartOption
export type CartGroup = { libraryCode: string; label: string; options: Option[] }

export function holdingChoices(
  holdings: { libraryCode: string; name: string; available: number; volumes: BookDetail["holdings"][number]["volumes"] }[],
  recordId: string,
  cart: MemberState["cart"],
  libraries: Library[],
  catalogRefFor: (libraryCode: string) => string | undefined,
): CartGroup[] {
  return holdings.map((holding) => ({
    libraryCode: holding.libraryCode,
    label: libraryName(libraries, holding.libraryCode, holding.name),
    options: holding.volumes.map((volume): Option => {
      const existing = cart.find((row) => row.recordId === recordId && row.volume === volume.value)
      const reason = existing
        ? existing.libraryCode === holding.libraryCode
          ? "已在借书车"
          : `该册已在${libraryName(libraries, existing.libraryCode)}借书车`
        : volume.disabledReason || (holding.available <= 0 ? "当前不可借" : undefined)
      const catalogRef = catalogRefFor(holding.libraryCode)
      return {
        item: {
          recordId,
          libraryCode: holding.libraryCode,
          volume: volume.value,
          ...(catalogRef ? { catalogRef } : {}),
        },
        volumeLabel: volume.label || volume.value,
        exclusiveKey: volume.exclusiveKey,
        reason,
      }
    }),
  }))
}

export function unavailableCartMessage(groups: CartGroup[]) {
  const options = groups.flatMap((group) => group.options)
  return (
    options.find((option) => option.reason && !option.reason.includes("借书车"))?.reason ||
    (options.some((option) => option.reason?.includes("借书车"))
      ? "所有可借册次已在借书车中。"
      : "该书当前暂无可借馆藏。")
  )
}

export function cartResultNotice(result: CartAddResult, libraries: Library[]) {
  const messages = [
    result.added?.length ? `已加入借书车 ${result.added.length} 册。` : "",
    result.alreadyPresent?.length ? `${result.alreadyPresent.length} 册已在借书车。` : "",
    ...new Set(
      result.conflicts?.map(
        ({ existing }) => `该册已在${libraryName(libraries, existing.libraryCode)}借书车。`,
      ),
    ),
    result.failed?.message,
    result.notSubmitted?.length ? `${result.notSubmitted.length} 册尚未提交。` : "",
  ].filter(Boolean)
  return {
    text: messages.join(" ") || "已读取借书车最新状态。",
    error: !!result.failed || !!result.conflicts?.length,
  }
}

function bookField(book: object | undefined, key: string) {
  if (!book || !(key in book)) return ""
  const value = (book as Record<string, unknown>)[key]
  return typeof value === "string" ? value.trim() : ""
}

export function VolumePicker({
  groups,
  selected,
  setSelected,
  returnFocus,
  operations,
  onClose,
  onConfirm,
  error,
}: {
  groups: { libraryCode: string; label: string; options: Option[] }[]
  selected: Option[]
  setSelected: (options: Option[]) => void
  returnFocus: HTMLElement
  operations: MemberOperations
  onClose: () => void
  onConfirm: (items: CartAction[]) => void
  error?: string
}) {
  const eligible = new Set(
    groups.flatMap((group) =>
      group.options.filter((option) =>
        !option.reason && operations.canWrite("member/cart/add", { items: [option.item] }),
      ).map((option) => cartKey(option.item)),
    ),
  )
  const valid = selected.filter((option) => eligible.has(cartKey(option.item)))
  const selectedKeys = new Set(valid.map((option) => cartKey(option.item)))
  return (
    <Overlay
      title="选择书库与册次"
      onClose={onClose}
      returnFocus={returnFocus}
      busy={operations.busy}
      actions={
        <>
          <span className="zsd-muted zsd-action-summary">已选 {valid.length} 册</span>
          <Button variant="outline" onClick={onClose} disabled={operations.busy}>
            取消
          </Button>
          <Button
            disabled={!valid.length}
            onClick={() => onConfirm(valid.map((option) => option.item))}
          >
            确认加入借书车
          </Button>
        </>
      }
    >
      <p className="zsd-muted">同一册只能选择一个书库。</p>
      {groups.map(({ libraryCode, label, options }) => (
        <FieldSet className="zsd-option-group" key={libraryCode}>
          <FieldLegend>{label}</FieldLegend>
          {options.map((option) => {
            const key = cartKey(option.item)
            const sameVolume = (other: Option) =>
              other.item.volume === option.item.volume ||
              (!!option.exclusiveKey && other.exclusiveKey === option.exclusiveKey)
            const remaining = valid.filter((other) => !sameVolume(other))
            const checked = selectedKeys.has(key)
            return (
              <CheckRow
                key={key}
                checked={checked}
                disabled={
                  !eligible.has(key) || (!checked && remaining.length >= MAX_BATCH_ADD)
                }
                onCheckedChange={(next) => setSelected(next ? [...remaining, option] : remaining)}
                aria-label={`${label} ${option.volumeLabel}`}
              >
                {option.volumeLabel}
                {option.reason && <small className="zsd-muted"> · {option.reason}</small>}
                {!option.reason && !operations.busy && !eligible.has(key) && <small className="zsd-muted"> · 此册有操作待核对</small>}
              </CheckRow>
            )
          })}
        </FieldSet>
      ))}
      {error && <Notice error>{error}</Notice>}
      <OperationNotice operations={operations} />
    </Overlay>
  )
}

export function Detail({
  api,
  active,
  selection,
  returnFocus,
  libraries,
  operations,
  onClose,
  notify,
}: {
  api: LibraryApi
  active: boolean
  selection: BookSelection
  returnFocus: HTMLElement
  libraries: Library[]
  operations: MemberOperations
  onClose: () => void
  notify: (message: string) => void
}) {
  const loadDetail = useCallback(() => {
    const { book, libraryCodes, sourceQuery } = selection
    return api.post<BookDetail>("catalog/detail", {
      recordId: book.recordId,
      ...(libraryCodes?.length ? { libraryCodes } : {}),
      ...(book.catalogRef ? { catalogRef: book.catalogRef } : {}),
      ...(sourceQuery ? { sourceQuery } : {}),
    })
  }, [api, selection])
  const loadMember = useCallback(
    () => api.get<MemberState>("member/state"),
    // Reload after every confirmed write, including operations reconciled by ID.
    [api, operations.revision],
  )
  const detail = useResource(loadDetail, active)
  const member = useResource(loadMember, active)
  const [confirmed, setConfirmed] = useState<{ result: MemberState; before?: MemberState }>()
  const [picker, setPicker] = useState<HTMLElement>()
  const cartButtonId = useId()
  const [selected, setSelected] = useState<Option[]>([])
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>()
  const book = { ...selection.book, ...detail.data?.book }
  const state = confirmed?.before === member.data && confirmed ? confirmed.result : member.data
  const favorite = !!state?.favorites.includes(book.recordId)
  const ready = active && !member.loading && !member.error && !!state
  const favoritePath = favorite ? "member/favorites/remove" : "member/favorites/add"
  const canFavorite = ready && operations.canWrite(favoritePath, { recordId: book.recordId })
  const holdings = detail.data?.holdings ?? []
  const pendingDetail = detail.loading && !detail.data
  const failedDetail = !!detail.error && !detail.data

  function reference(code: string) {
    return (
      selection.editions?.find((edition) => edition.libCode === code)?.catalogRef ||
      detail.data?.book?.catalogRef ||
      selection.book.catalogRef
    )
  }

  const groups = holdingChoices(holdings, book.recordId, state?.cart ?? [], libraries, reference)
  const options = groups.flatMap((group) => group.options).filter((option) => !option.reason)
  const canAdd = ready && !detail.loading && !detail.error &&
    options.some((option) => operations.canWrite("member/cart/add", { items: [option.item] }))
  const favoriteCode =
    holdings.find((holding) => holding.available > 0)?.libraryCode ||
    holdings[0]?.libraryCode ||
    detail.data?.book?.libCode ||
    selection.editions?.[0]?.libCode
  const classNo =
    detail.data?.book?.classNo?.trim() ||
    selection.editions?.find((edition) => edition.classNo?.trim())?.classNo?.trim() ||
    bookField(selection.book, "classNo")
  const description = detail.data?.description
    ? detail.data.description
    : pendingDetail
      ? "正在加载简介…"
      : detail.data?.warnings.some((warning) => warning.includes("简介"))
        ? "作品简介暂时无法加载。"
        : "馆藏记录暂未提供作品简介。"
  const requestedCodes = selection.libraryCodes?.filter(Boolean) ?? []
  const stockCodes = requestedCodes.length
    ? requestedCodes
    : holdings.map((holding) => holding.libraryCode)
  const stock = (stockCodes.length ? stockCodes : [""]).map((code) => {
    const holding = code ? holdings.find((item) => item.libraryCode === code) : undefined
    const edition = code ? selection.editions?.find((item) => item.libCode === code) : undefined
    const place = code
      ? libraryName(libraries, code, holding?.name || edition?.place)
      : bookField(selection.book, "place") || selection.editions?.find((item) => item.place)?.place || "暂无馆藏地址"
    const available = holding?.available
    const text = pendingDetail
      ? "库存加载中…"
      : failedDetail
        ? "库存未知"
        : available && available > 0
          ? `可借 ${available} 本`
          : "暂不可借"
    const tone = pendingDetail || failedDetail ? "pending" : available && available > 0 ? "available" : "unavailable"
    return { key: code || "unknown", place, text, tone }
  })
  const cartSettled =
    ready &&
    !pendingDetail &&
    !failedDetail &&
    holdings.some((holding) => holding.available > 0) &&
    !options.length &&
    groups.some((group) => group.options.some((option) => option.reason?.includes("借书车")))
  const publication = [
    ["作者", book.author],
    ["出版社", book.publisher],
    ["出版年份", book.year],
    ["ISBN", book.isbn],
    ["索书号", classNo],
  ]

  function closePicker() {
    setSelected([])
    setPicker(undefined)
  }

  async function changeFavorite() {
    if (!canFavorite || (!favorite && (!favoriteCode || detail.loading || detail.error))) return
    setFeedback(undefined)
    try {
      const catalogRef = favoriteCode ? reference(favoriteCode) : undefined
      const result = await operations.write<FavoriteResult>(
        favoritePath,
        favorite
          ? { recordId: book.recordId }
          : {
              recordId: book.recordId,
              libraryCode: favoriteCode ?? "",
              ...(catalogRef ? { catalogRef } : {}),
            },
      )
      if (!api.isCurrent()) return
      if (result.state) setConfirmed({ result: result.state, before: member.data })
      notify(favorite ? "已取消收藏。" : "已收藏图书。")
    } catch (error) {
      const text = memberWriteError(error)
      if (api.isCurrent() && text) notify(text)
    }
  }

  async function addToCart(items: CartAction[]) {
    if (!canAdd || !operations.canWrite("member/cart/add", { items })) return
    setFeedback(undefined)
    try {
      const result = await operations.write<CartAddResult>("member/cart/add", { items })
      if (!api.isCurrent()) return
      if (result.state) setConfirmed({ result: result.state, before: member.data })
      const notice = cartResultNotice(result, libraries)
      const { text } = notice
      const error = notice.error
      setFeedback(notice)
      if (result.failed?.uncertain || !error) closePicker()
      notify(text)
    } catch (error) {
      const text = memberWriteError(error)
      if (api.isCurrent() && text) {
        setFeedback({ text, error: true })
        notify(text)
      }
    }
  }

  return (
    <>
      <Overlay
        title="图书详情"
        onClose={onClose}
        returnFocus={returnFocus}
        wide
        plain
        className="zsd-detail-dialog"
        busy={operations.busy && !picker}
        actions={
          <>
            <Button
              variant="outline"
              aria-pressed={favorite}
              disabled={!canFavorite || (!favorite && (!favoriteCode || detail.loading || !!detail.error))}
              onClick={() => void changeFavorite()}
            >
              {favorite ? "取消收藏" : "加入收藏"}
            </Button>
            <Button
              id={cartButtonId}
              disabled={!canAdd || !options.length}
              onClick={(event) => {
                if (options.length === 1) void addToCart([options[0].item])
                else {
                  setFeedback(undefined)
                  setPicker(event.currentTarget)
                }
              }}
            >
              {cartSettled ? "已在书车" : "加入借书车"}
            </Button>
          </>
        }
      >
        <div className="zsd-detail-hero">
          <Cover url={book.cover} />
          <div className="zsd-detail-intro">
            <h2>{book.title || "书名未提供"}</h2>
            <p className="zsd-detail-author">{book.author || "佚名"}</p>
            <div className="zsd-detail-status">
              {stock.map((line) => (
                <p
                  className={`zsd-detail-stock${line.tone === "pending" ? "" : ` is-${line.tone}`}`}
                  key={line.key}
                >
                  <span className="zsd-detail-place">{line.place}</span>
                  <span>{` · ${line.text}`}</span>
                </p>
              ))}
            </div>
          </div>
        </div>
        {pendingDetail && (
          <p className="zsd-sr-only" role="status">
            正在加载图书详情…
          </p>
        )}
        {member.loading && !state && (
          <p className="zsd-sr-only" role="status">
            正在读取收藏与书车状态…
          </p>
        )}
        {detail.error && <Retry message={detail.error} onRetry={detail.refresh} />}
        <div className="zsd-detail-sections">
          <section className="zsd-detail-section">
            <h3>作品简介</h3>
            <p className="zsd-detail-description">{description}</p>
          </section>
          <section className="zsd-detail-section">
            <h3>出版信息</h3>
            <dl className="zsd-detail-meta">
              {publication.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value || "暂无记录"}</dd>
                </div>
              ))}
            </dl>
          </section>
        </div>
        {member.error && <Retry message={member.error} onRetry={member.refresh} />}
        <OperationNotice operations={operations} />
        {detail.data?.warnings?.map((warning, index) => (
          <Notice key={index}>{warning}</Notice>
        ))}
      </Overlay>
      {picker && (
        <VolumePicker
          groups={groups.filter((group) => group.options.length)}
          selected={selected}
          setSelected={setSelected}
          returnFocus={picker}
          operations={operations}
          onClose={closePicker}
          error={feedback?.text}
          onConfirm={(items) => void addToCart(items)}
        />
      )}
    </>
  )
}
