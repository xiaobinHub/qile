import { useCallback, useEffect, useRef, useState } from "react"
import { Badge } from "@shared/components/ui/badge"
import { errorText, RequestError, useResource, type LibraryApi } from "./api"
import type { Items, Quote, Receipt } from "./types"
import { Button, Loading, Notice, Retry } from "./ui"

const preDispatchRejections = new Set([
  "ORDER_QUOTE_EXPIRED",
  "ORDER_CHANGED",
  "ORDER_CART_CHANGED",
  "ORDER_UNAVAILABLE",
  "ORDER_ADDRESS_INVALID",
  "ORDER_COUPON_INVALID",
  "ORDER_READER_BLOCKED",
  "ORDER_SELECTION_INVALID",
  "ORDER_ALREADY_RECORDED",
  "OPERATION_IN_PROGRESS",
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
const uncheckedMessage = "提交响应未收到，请查询本次借阅结果。"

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
            entry[1] > 0,
        )
      : []
  } catch {
    return []
  }
}

function rememberSubmission(key: string, receipt: Receipt, replaced?: string) {
  try {
    const pending = new Map(storedSubmissions(key))
    if (replaced) pending.delete(replaced)
    if (receipt.status === "processing" || receipt.status === "uncertain") {
      pending.set(receipt.id, receipt.count)
    } else {
      pending.delete(receipt.id)
    }
    if (pending.size) sessionStorage.setItem(key, JSON.stringify([...pending]))
    else sessionStorage.removeItem(key)
  } catch {
    // The server journal remains available even when browser storage is disabled.
  }
}

function requireReceipt(receipt: Receipt): Receipt {
  if (
    !receipt ||
    typeof receipt.id !== "string" ||
    !Object.hasOwn(labels, receipt.status) ||
    (receipt.cleanup !== "pending" && receipt.cleanup !== "done") ||
    typeof receipt.message !== "string" ||
    !Number.isSafeInteger(receipt.count) ||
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

export const existingReceiptId = (error: unknown) =>
  error instanceof RequestError && error.code === "ORDER_ALREADY_RECORDED"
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
  const [local, setLocal] = useState<Record<string, Receipt>>(() =>
    Object.fromEntries(
      restored.map(([id, count]) => [
        id,
        {
          id,
          count,
          status: "uncertain",
          cleanup: "pending",
          amount: 0,
          message: uncheckedMessage,
        },
      ]),
    ),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<Set<string>>(new Set())
  const [revision, setRevision] = useState(0)
  const [historyRevision, setHistoryRevision] = useState(0)
  const known = useRef(new Map<string, Receipt>())
  const locked = useRef(new Set<string>())
  const attempted = useRef(new Set<string>())
  const restoredIds = useRef(restored.map(([id]) => id))

  const record = useCallback(
    (receipt: Receipt, temporaryId?: string) => {
      const replaced = temporaryId && temporaryId !== receipt.id ? temporaryId : undefined
      if (replaced) known.current.delete(replaced)
      known.current.set(receipt.id, receipt)
      rememberSubmission(storageKey, receipt, replaced)
      setLocal((previous) => {
        const next = { ...previous, [receipt.id]: receipt }
        if (replaced) delete next[replaced]
        return next
      })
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
      const previous = known.current.get(receipt.id)
      record(receipt, temporaryId)
      if (
        receipt.status === "submitted" &&
        (previous?.status !== "submitted" || previous.cleanup !== receipt.cleanup)
      )
        refreshCart()
      if (!temporaryId && receipt.status === "submitted" && previous?.status !== "submitted")
        setHistoryRevision((previous) => previous + 1)
      return receipt
    },
    [api, record, refreshCart],
  )

  async function submit(quote: Quote) {
    const { id, count } = quote
    if (attempted.current.has(id) || !start(id)) return
    attempted.current.add(id)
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
          record({ ...initial, id: linkedId, status: "uncertain", message: uncheckedMessage }, id)
          setErrors((previous) => ({ ...previous, [linkedId]: errorText(cause) }))
          return linkedId
        }
      }
      if (definitelyRejected(error)) {
        return update(
          { ...initial, status: "rejected", cleanup: "done", message: errorText(error) },
          id,
        ).id
      }
      try {
        return update(await api.get<Receipt>(receiptPath(id)), id).id
      } catch (cause) {
        if (!api.isCurrent()) return
        setErrors((previous) => ({ ...previous, [id]: errorText(cause) }))
        return update(
          {
            ...initial,
            status: "uncertain",
            message: uncheckedMessage,
          },
          id,
        ).id
      }
    } finally {
      finish(id)
      if (api.isCurrent()) setHistoryRevision((previous) => previous + 1)
    }
  }

  const loadReceipt = useCallback(
    async (id: string, cleanup: boolean) => {
      if (!start(id)) return
      try {
        const next = cleanup
          ? await api.post<Receipt>("checkout/cleanup", { id })
          : await api.get<Receipt>(receiptPath(id))
        return update(next)
      } catch (error) {
        if (!api.isCurrent()) return
        if (cleanup && !definitelyRejected(error)) {
          try {
            return update(await api.get<Receipt>(receiptPath(id)))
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

  return {
    revision,
    historyRevision,
    local,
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
  const pendingCleanup = receipt.status === "submitted" && receipt.cleanup === "pending"
  const needsCheck =
    pendingCleanup || receipt.status === "uncertain" || receipt.status === "processing"
  return (
    <article className="zsd-box zsd-stack">
      <div className="zsd-spread">
        <h3>{labels[receipt.status]}</h3>
        <Badge variant="outline">
          {receipt.count} 册 · {receipt.amount} 元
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
  const load = useCallback(
    () => api.get<Items<Receipt>>("checkout/receipts"),
    [api, receipts.revision],
  )
  const resource = useResource(load, active)
  if (!active) return null
  const items = new Map(resource.data?.items.map((item) => [item.id, item]) ?? [])
  for (const receipt of Object.values(receipts.local)) items.set(receipt.id, receipt)
  if (!items.size && !resource.error && !resource.loading) return null
  return (
    <section className="zsd-stack" aria-label="借阅提交回执">
      <h2>借阅提交回执</h2>
      {resource.loading && !resource.data && <Loading label="正在读取待处理回执…" />}
      {resource.error && <Retry message={resource.error} onRetry={resource.refresh} />}
      {[...items.values()].map((receipt) => (
        <ReceiptCard key={receipt.id} receipt={receipt} receipts={receipts} />
      ))}
    </section>
  )
}
