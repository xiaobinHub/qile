import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@shared/components/ui/badge"
import { errorText, RequestError, useResource, type LibraryApi } from "./api"
import type { Items, Quote, Receipt } from "./types"
import { Button, Notice, Retry } from "./ui"

const preDispatchRejections = new Set([
  "ORDER_QUOTE_EXPIRED",
  "ORDER_CHANGED",
  "ORDER_CART_CHANGED",
  "ORDER_UNAVAILABLE",
  "ORDER_ADDRESS_INVALID",
  "ORDER_COUPON_INVALID",
  "ORDER_READER_BLOCKED",
  "ORDER_SELECTION_INVALID",
  "ORDER_SELECTION_CONFLICT",
  "ORDER_ALREADY_RECORDED",
  "OPERATION_IN_PROGRESS",
  "MEMBER_TARGET_PENDING",
  "ACTION_UNAVAILABLE",
  "VALIDATION_ERROR",
])
const labels: Record<Receipt["status"], string> = {
  processing: "提交处理中",
  uncertain: "提交结果待核对",
  submitted: "借阅订单已提交",
  rejected: "借阅订单未提交",
}
const receiptPath = (id: string) => `checkout/status/${encodeURIComponent(id)}`
const receiptCacheDurationMs = 30_000
const uncheckedMessage = "提交响应未收到，请查询本次借阅结果。"

function uncheckedReceipt(id: string, count: number): Receipt {
  return { id, count, status: "uncertain", cleanup: "pending", amount: 0, message: uncheckedMessage }
}

function storedSubmissions(key: string): [string, number][] {
  try {
    const entries: unknown = JSON.parse(sessionStorage.getItem(key) || "[]")
    return Array.isArray(entries)
      ? entries.filter(
          (entry): entry is [string, number] =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            /^[0-9a-f-]{36}$/i.test(entry[0]) &&
            Number.isSafeInteger(entry[1]) &&
            entry[1] >= 0,
        )
      : []
  } catch {
    return []
  }
}

function rememberSubmission(key: string, receipt: Receipt, requestedId: string, knownCount: number) {
  let count = receipt.count || knownCount
  try {
    const pending = new Map(storedSubmissions(key))
    count ||= pending.get(requestedId) || pending.get(receipt.id) || 0
    if (requestedId !== receipt.id) pending.delete(requestedId)
    if (receipt.status === "processing" || receipt.status === "uncertain") {
      pending.set(receipt.id, count)
    } else {
      pending.delete(receipt.id)
    }
    if (pending.size) sessionStorage.setItem(key, JSON.stringify([...pending]))
    else sessionStorage.removeItem(key)
  } catch {
    // The server journal remains available even when browser storage is disabled.
  }
  return count
}

function requireReceipt(receipt: Receipt): Receipt {
  if (
    !receipt ||
    typeof receipt.id !== "string" ||
    !Object.hasOwn(labels, receipt.status) ||
    (receipt.cleanup !== "pending" && receipt.cleanup !== "done") ||
    typeof receipt.message !== "string" ||
    !Number.isSafeInteger(receipt.count) ||
    receipt.count < 0 ||
    typeof receipt.amount !== "number"
  )
    throw new RequestError("服务返回的借阅回执格式不正确。", "INVALID_RESPONSE", undefined, true)
  return receipt
}

function definitelyRejected(error: unknown) {
  return (
    error instanceof RequestError &&
    (error.dispatchState === "not_dispatched" ||
      (!error.transport && preDispatchRejections.has(error.code)))
  )
}

export function isCheckoutRejection(error: unknown, code: string): error is RequestError {
  return error instanceof RequestError && !error.transport && !error.dispatchState && error.code === code
}

export const existingReceiptId = (error: unknown) =>
  isCheckoutRejection(error, "ORDER_ALREADY_RECORDED")
    ? error.receiptId || error.operationId
    : undefined

export function useReceipts(
  api: LibraryApi,
  active: boolean,
  refreshCart: () => void,
  childId: string,
  bindingRevision: number,
) {
  const storageKey = `zhishudali:checkout-submissions:${encodeURIComponent(childId)}:${bindingRevision}`
  const [restored] = useState(() => storedSubmissions(storageKey))
  const [receiptIdsByQuote, setReceiptIdsByQuote] = useState<Record<string, string>>({})
  const [local, setLocal] = useState<Record<string, Receipt>>(() =>
    Object.fromEntries(restored.map(([id, count]) => [id, uncheckedReceipt(id, count)])),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<Set<string>>(new Set())
  const [revision, setRevision] = useState(0)
  const [historyRevision, setHistoryRevision] = useState(0)
  const known = useRef(local)
  const locked = useRef(new Set<string>())
  const aliases = useRef(receiptIdsByQuote)
  const restoredIds = useRef(restored.map(([id]) => id))
  const awaitingStatus = useRef(new Set(restoredIds.current))
  const statusChecks = useRef(new Map<string, { attempts: number; nextAt: number }>())

  const record = useCallback(
    (receipt: Receipt, requestedId = receipt.id) => {
      const previous = known.current
      const knownCount = previous[requestedId]?.count || previous[receipt.id]?.count || 0
      const count = rememberSubmission(storageKey, receipt, requestedId, knownCount)
      const saved = { ...receipt, count }
      const next = { ...previous, [receipt.id]: saved }
      if (requestedId !== receipt.id) {
        delete next[requestedId]
        const ids = { ...aliases.current, [requestedId]: receipt.id }
        for (const [quoteId, target] of Object.entries(aliases.current)) {
          if (target === requestedId) ids[quoteId] = receipt.id
        }
        aliases.current = ids
        setReceiptIdsByQuote(ids)
      }
      known.current = next
      setLocal(next)
      return saved
    },
    [storageKey],
  )

  const start = useCallback(
    (id: string) => {
      if (!active || !api.isCurrent() || locked.current.has(id)) return false
      locked.current.add(id)
      setBusy(new Set(locked.current))
      setErrors((previous) => ({ ...previous, [id]: "" }))
      return true
    },
    [active, api],
  )

  const finish = useCallback(
    (id: string) => {
      locked.current.delete(id)
      if (!api.isCurrent()) return
      setBusy(new Set(locked.current))
      setRevision((previous) => previous + 1)
    },
    [api],
  )

  const update = useCallback(
    (receipt: Receipt, temporaryId?: string) => {
      api.requireCurrent()
      requireReceipt(receipt)
      awaitingStatus.current.delete(receipt.id)
      if (temporaryId) awaitingStatus.current.delete(temporaryId)
      const previous = known.current[receipt.id]
      const saved = record(receipt, temporaryId)
      if (
        receipt.status === "submitted" &&
        (previous?.status !== "submitted" || previous.cleanup !== receipt.cleanup)
      )
        refreshCart()
      if (!temporaryId && receipt.status === "submitted" && previous?.status !== "submitted")
        setHistoryRevision((previous) => previous + 1)
      return saved
    },
    [api, record, refreshCart],
  )

  async function submit(quote: Quote, onMemberTargetPending?: () => void) {
    if (!active || !api.isCurrent()) return
    const { id, count } = quote
    const receiptId = aliases.current[id] ?? id
    if (!known.current[receiptId]) {
      const pending = storedSubmissions(storageKey).find(([savedId]) => savedId === receiptId)
      if (pending) {
        awaitingStatus.current.add(receiptId)
        record(uncheckedReceipt(receiptId, pending[1] || count))
      }
    }
    if (known.current[receiptId] || receiptId !== id)
      return (await loadReceipt(id, false))?.id ?? aliases.current[id] ?? id
    if (!start(id)) return
    const initial: Receipt = {
      id,
      status: "processing",
      cleanup: "pending",
      count,
      amount: 0,
      message: "正在提交借阅订单…",
    }
    record(initial)
    try {
      return update(await api.post<Receipt>("checkout/submit", { id }), id).id
    } catch (error) {
      if (!api.isCurrent()) return
      const linkedId = existingReceiptId(error)
      if (linkedId) {
        try {
          return update(await api.get<Receipt>(receiptPath(linkedId)), id).id
        } catch (cause) {
          if (!api.isCurrent()) return
          awaitingStatus.current.add(linkedId)
          record({ ...initial, id: linkedId, status: "uncertain", message: uncheckedMessage }, id)
          setErrors((previous) => ({ ...previous, [linkedId]: errorText(cause) }))
          return linkedId
        }
      }
      if (definitelyRejected(error)) {
        const rejected = update(
          { ...initial, status: "rejected", cleanup: "done", message: errorText(error) },
          id,
        )
        if (isCheckoutRejection(error, "MEMBER_TARGET_PENDING")) onMemberTargetPending?.()
        return rejected.id
      }
      try {
        return update(await api.get<Receipt>(receiptPath(id)), id).id
      } catch (cause) {
        if (!api.isCurrent()) return
        setErrors((previous) => ({ ...previous, [id]: errorText(cause) }))
        awaitingStatus.current.add(id)
        record({ ...initial, status: "uncertain", message: uncheckedMessage })
        return id
      }
    } finally {
      finish(id)
      if (api.isCurrent()) setHistoryRevision((previous) => previous + 1)
    }
  }

  const loadReceipt = useCallback(
    async (requestedId: string, cleanup: boolean) => {
      const id = aliases.current[requestedId] ?? requestedId
      if (!start(id)) return
      try {
        const next = cleanup
          ? await api.post<Receipt>("checkout/cleanup", { id })
          : await api.get<Receipt>(receiptPath(id))
        return update(next, next.id === id ? undefined : id)
      } catch (error) {
        if (!api.isCurrent()) return
        if (cleanup && !definitelyRejected(error)) {
          try {
            const next = await api.get<Receipt>(receiptPath(id))
            return update(next, next.id === id ? undefined : id)
          } catch {
            // Keep the previously confirmed submission and check its cleanup separately.
          }
        }
        if (api.isCurrent()) setErrors((previous) => ({ ...previous, [id]: errorText(error) }))
      } finally {
        finish(id)
      }
    },
    [api, finish, start, update],
  )

  useEffect(() => {
    if (!active || !api.isCurrent()) return
    const saved = restoredIds.current
    restoredIds.current = []
    for (const id of saved) void loadReceipt(id, false)
  }, [active, api, loadReceipt])

  useEffect(() => {
    if (!active || !api.isCurrent()) return
    const timers: number[] = []
    for (const receipt of Object.values(local)) {
      if (receipt.status !== "processing" && !awaitingStatus.current.has(receipt.id)) {
        statusChecks.current.delete(receipt.id)
        continue
      }
      if (busy.has(receipt.id)) continue
      const check = statusChecks.current.get(receipt.id) ?? { attempts: 0, nextAt: Date.now() + 2_000 }
      statusChecks.current.set(receipt.id, check)
      if (check.attempts >= 20) continue
      timers.push(window.setTimeout(() => {
        check.attempts += 1
        check.nextAt = Date.now() + Math.min(15_000, 2_000 * 2 ** check.attempts)
        void loadReceipt(receipt.id, false)
      }, Math.max(0, check.nextAt - Date.now())))
    }
    return () => timers.forEach(window.clearTimeout)
  }, [active, api, busy, loadReceipt, local])

  return {
    revision,
    historyRevision,
    local,
    receiptIdsByQuote,
    errors,
    busy,
    active,
    submit,
    lookup: (id: string) => loadReceipt(id, false),
    cleanup: (receipt: Receipt) => {
      if (receipt.status === "submitted" && receipt.cleanup === "pending")
        return loadReceipt(receipt.id, true)
    },
    record: update,
  }
}

export type Receipts = ReturnType<typeof useReceipts>

export function ReceiptCard({ receipt, receipts }: { receipt: Receipt; receipts: Receipts }) {
  const busy = receipts.busy.has(receipt.id)
  const countLabel = receipt.count === 0 && receipt.status === "uncertain" ? "册数待核对" : `${receipt.count} 册`
  const pendingCleanup = receipt.status === "submitted" && receipt.cleanup === "pending"
  const needsCheck =
    pendingCleanup || receipt.status === "uncertain" || receipt.status === "processing"
  return (
    <article className="zsd-box zsd-stack">
      <div className="zsd-spread">
        <h3>{labels[receipt.status]}</h3>
        <Badge variant="outline">
          {countLabel} · {receipt.amount} 元
        </Badge>
      </div>
      <p aria-live="polite">{receipt.message}</p>
      {pendingCleanup && <p className="zsd-muted">本次借阅的图书待从借书车移除。</p>}
      {receipt.status === "uncertain" && (
        <p className="zsd-muted">也可前往佛山图书馆官方小程序核对订单。</p>
      )}
      {receipts.errors[receipt.id] && <Notice error>{receipts.errors[receipt.id]}</Notice>}
      {needsCheck && (
        <div className="zsd-wrap">
          <Button
            variant="outline"
            disabled={busy || !receipts.active}
            onClick={() => void receipts.lookup(receipt.id)}
          >
            {busy ? "正在核对…" : "查询提交状态"}
          </Button>
          {pendingCleanup && (
            <Button
              disabled={busy || !receipts.active}
              onClick={() => void receipts.cleanup(receipt)}
            >
              重试清理借书车
            </Button>
          )}
        </div>
      )}
    </article>
  )
}

export function ReceiptList({
  api,
  active,
  receipts,
}: {
  api: LibraryApi
  active: boolean
  receipts: Receipts
}) {
  const load = useMemo(() => {
    let request: Promise<Items<Receipt>> | undefined
    let receivedAt: number | undefined
    return () => {
      if (request && (receivedAt === undefined || Date.now() - receivedAt < receiptCacheDurationMs))
        return request

      receivedAt = undefined
      request = api.get<Items<Receipt>>("checkout/receipts").then(
        (data) => {
          receivedAt = Date.now()
          return data
        },
        (error: unknown) => {
          request = undefined
          throw error
        },
      )
      return request
    }
  }, [api, receipts.revision])
  const resource = useResource(load, active)
  if (!active) return null
  const items = new Map(resource.data?.items.map((item) => [item.id, item]) ?? [])
  for (const receipt of Object.values(receipts.local)) items.set(receipt.id, receipt)
  if (!items.size && !resource.error) return null
  return (
    <section className="zsd-stack" aria-label="借阅提交回执">
      <h2>借阅提交回执</h2>
      {resource.error && <Retry message={resource.error} onRetry={resource.refresh} />}
      {[...items.values()].map((receipt) => (
        <ReceiptCard key={receipt.id} receipt={receipt} receipts={receipts} />
      ))}
    </section>
  )
}
