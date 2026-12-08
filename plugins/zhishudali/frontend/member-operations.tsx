import { useCallback, useEffect, useRef, useState } from "react"
import { errorText, newOperationId, RequestError, type LibraryApi } from "./api"
import type { CartKey, LoanKey, LoanRenewResult, OperationResult } from "./types"
import { Button, Notice } from "./ui"

export const loanReturnPath = "member/loans/return"

const memberWriteLabels = {
  "member/favorites/add": "收藏图书",
  "member/favorites/remove": "取消收藏",
  "member/cart/add": "加入借书车",
  "member/cart/remove": "移除图书",
  "member/coupons/claim": "领取优惠券",
  "member/loans/renew": "续借图书",
  [loanReturnPath]: "预约还书",
  "member/addresses/save": "保存地址",
  "member/addresses/default": "设置默认地址",
  "member/addresses/remove": "删除地址",
}

type MemberWritePath = keyof typeof memberWriteLabels
type MemberGroup = "cart" | "favorites" | "coupons" | "addresses" | "loans"
type MemberTarget = {
  recordId?: string
  libraryCode?: string
  volume?: string
  id?: string
  barcode?: string
  loanDate?: string
  setsDefault?: true
}
type MemberInput = MemberTarget & { items?: CartKey[] | LoanKey[]; input?: { isDefault?: boolean } }
type Operation = { id: string; path: MemberWritePath; targets?: MemberTarget[] }
export type AddressSaveResult = { savedAddressId?: string }
type Pending = Operation & {
  phase: "sending" | "checking" | "pending"
  message: string
  onAddressSaved?: (result: AddressSaveResult) => void
}
type ConflictTargets = Partial<Record<MemberGroup, MemberTarget[]>>
type Lookup = { key: string; targets: ConflictTargets; loading: boolean; message: string }
type MemberStatus = OperationResult & AddressSaveResult & {
  operationId?: string
  path?: string
  pendingTargets?: unknown
}
type WriteOutcome = Partial<LoanRenewResult> & {
  ok?: boolean
  failed?: { action?: unknown; uncertain?: boolean }
}

const pendingMessage = "暂未确认操作结果。"
const checkingMessage = "正在查询原操作结果…"
const legacyLookupErrors = new Set(["INVALID_QUERY", "VALIDATION_ERROR", "ACTION_UNAVAILABLE"])
const ambiguousCodes = new Set([
  "ACTION_UNCONFIRMED",
  "REQUEST_TIMEOUT",
  "UPSTREAM_TIMEOUT",
  "OPERATION_UNCERTAIN",
  "RESULT_UNCERTAIN",
  "SERVICE_UNAVAILABLE",
  "OPERATION_CONFLICT",
  "REVISION_CONFLICT",
  "plugin_context_revoked",
])

function category(path: MemberWritePath): MemberGroup {
  return path.split("/")[1] as MemberGroup
}

function validLoanDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function parseTargets(path: MemberWritePath, value: unknown, source: "receipt" | "input" = "receipt"): MemberTarget[] | undefined {
  if (!Array.isArray(value)) return
  const targets: MemberTarget[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return
    switch (category(path)) {
      case "cart":
        if (
          typeof item.recordId !== "string" ||
          !item.recordId ||
          typeof item.libraryCode !== "string" ||
          !item.libraryCode ||
          typeof item.volume !== "string" ||
          !item.volume
        )
          return
        targets.push({
          recordId: item.recordId,
          libraryCode: item.libraryCode,
          volume: item.volume,
        })
        break
      case "favorites":
        if (typeof item.recordId !== "string" || !item.recordId) return
        targets.push({ recordId: item.recordId })
        break
      case "coupons":
        if (typeof item.id !== "string" || !item.id) return
        targets.push({ id: item.id })
        break
      case "loans": {
        const { barcode, loanDate } = item
        if (typeof barcode !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(barcode)) return
        const dated = validLoanDate(loanDate)
        if (source === "input" && loanDate != null && !dated) return
        targets.push(dated ? { barcode, loanDate } : { barcode })
        break
      }
      case "addresses":
        if (item.id !== undefined && (typeof item.id !== "string" || !item.id)) return
        if (!item.id && path !== "member/addresses/save") return
        targets.push({
          ...(item.id ? { id: item.id } : {}),
          ...(item.setsDefault ? { setsDefault: true } : {}),
        })
    }
  }
  return targets
}

function writeTargets(path: MemberWritePath, body: MemberInput) {
  if (path === "member/cart/add" || category(path) === "loans") return parseTargets(path, body.items, "input")
  if (category(path) === "addresses")
    return parseTargets(path, [
      { id: body.id, setsDefault: path.endsWith("/default") || body.input?.isDefault },
    ])
  return parseTargets(path, [body])
}

export function sameLoan(a: MemberTarget, b: MemberTarget) {
  // A barcode-only receipt from an earlier version stays locked until the host supplies its date.
  return a.barcode === b.barcode && (!a.loanDate || !b.loanDate || a.loanDate === b.loanDate)
}

function overlaps(group: MemberGroup, a: MemberTarget, b: MemberTarget) {
  if (group === "cart") return a.recordId === b.recordId && a.volume === b.volume
  if (group === "favorites") return a.recordId === b.recordId
  if (group === "loans") return sameLoan(a, b)
  return a.id === b.id || !!(a.setsDefault && b.setsDefault)
}

function matchesPending(group: MemberGroup, pending: MemberTarget[] | undefined, requested?: MemberTarget[]) {
  if (!requested?.length) return false
  return pending === undefined || pending.some((target) => requested.some((other) => overlaps(group, target, other)))
}

function conflicts(entries: Pending[], group: MemberGroup, targets: MemberTarget[]) {
  return entries.some((entry) => category(entry.path) === group && matchesPending(group, entry.targets, targets))
}

async function loadConflicts(api: LibraryApi, targets: ConflictTargets) {
  const read = (body: ConflictTargets) => api.post<{ items: MemberStatus[] }>("member/operations/conflicts", body)
  try {
    return await read(targets)
  } catch (error) {
    const loans = targets.loans
    if (
      !loans?.some((loan) => loan.loanDate) ||
      !(error instanceof RequestError) || error.transport || error.dispatchState ||
      !legacyLookupErrors.has(error.code)
    ) throw error
    // 1.0.83 accepts only the barcode. Keep the original dates for matching its pending receipts.
    return read({ ...targets, loans: loans.map(({ barcode }) => ({ barcode })) })
  }
}

function readOperation(id: unknown, path: unknown, targets: unknown): Operation | undefined {
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
    typeof path !== "string" ||
    !Object.hasOwn(memberWriteLabels, path)
  )
    return
  const writePath = path as MemberWritePath
  return { id, path: writePath, targets: parseTargets(writePath, targets) }
}

function readOperations(key: string): Pending[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(key) ?? "[]")
    const entries = new Map<string, Pending>()
    for (const item of Array.isArray(raw) ? raw : [raw]) {
      const entry = readOperation(item?.id, item?.path, item?.targets)
      if (entry) entries.set(entry.id, { ...entry, phase: "pending", message: checkingMessage })
    }
    return [...entries.values()]
  } catch {
    return []
  }
}

export const memberWriteError = (error: unknown) =>
  error instanceof RequestError && error.code === "ACTION_UNCONFIRMED" ? "" : errorText(error)

export function useMemberOperations(
  api: LibraryApi,
  notify: (message: string) => void,
  active: boolean,
  childId: string,
  bindingRevision: number,
) {
  const storageKey = `zhishudali:member-operation:${encodeURIComponent(childId)}:${bindingRevision}`
  const [entries, setEntries] = useState(() => readOperations(storageKey))
  const current = useRef(entries)
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const checking = useRef(new Set<string>())
  const finding = useRef(new Set<string>())
  const [lookups, setLookups] = useState<Lookup[]>([])
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((value) => value + 1), [])

  const save = useCallback(
    (next: Pending[], required = false) => {
      try {
        if (next.length)
          sessionStorage.setItem(
            storageKey,
            JSON.stringify(next.map(({ id, path, targets }) => ({ id, path, targets }))),
          )
        else sessionStorage.removeItem(storageKey)
      } catch {
        if (required)
          throw new RequestError(
            "浏览器无法保留操作编号，请开启会话存储后再试。",
            "STORAGE_UNAVAILABLE",
          )
      }
      current.current = next
      setEntries(next)
    },
    [storageKey],
  )

  const update = useCallback(
    (id: string, change?: Partial<Pending>) => {
      save(
        change
          ? current.current.map((item) => (item.id === id ? { ...item, ...change } : item))
          : current.current.filter((item) => item.id !== id),
      )
    },
    [save],
  )

  async function findConflicts(targets: ConflictTargets) {
    const key = JSON.stringify(targets)
    if (!api.isCurrent() || finding.current.has(key)) return
    finding.current.add(key)
    const report = (message: string, loading: boolean) =>
      setLookups((previous) => [
        ...previous.filter((item) => item.key !== key),
        { key, targets, message, loading },
      ])
    report("正在查找此项目的原操作…", true)
    try {
      const { items } = await loadConflicts(api, targets)
      api.requireCurrent()
      if (!Array.isArray(items)) throw new RequestError("会员回执格式不正确。", "INVALID_RESPONSE")
      const merged = new Map(current.current.map((entry) => [entry.id, entry]))
      let found = false
      for (const item of items) {
        const entry = readOperation(item.operationId, item.path, item.pendingTargets)
        if (!entry) throw new RequestError("会员回执格式不正确。", "INVALID_RESPONSE")
        const group = category(entry.path)
        if (!matchesPending(group, entry.targets, targets[group])) continue
        found = true
        const previous = merged.get(entry.id)
        if (previous) {
          if (previous.path !== entry.path) throw new RequestError("回执与原操作不一致。", "OPERATION_CONFLICT")
          merged.set(entry.id, { ...previous, targets: entry.targets })
        } else
          merged.set(entry.id, {
            ...entry,
            phase: "pending",
            message: item.message || pendingMessage,
          })
      }
      if (found) {
        save([...merged.values()])
        dismissLookup(key)
      } else report("当前儿童和读者证下没有可核对的原操作。", false)
    } catch (error) {
      if (api.isCurrent()) report(errorText(error), false)
    } finally {
      finding.current.delete(key)
    }
  }

  function dismissLookup(key: string) {
    setLookups((previous) => previous.filter((item) => item.key !== key))
  }

  const check = useCallback(
    async (id: string, closeUnstarted = true) => {
      const operation = current.current.find((item) => item.id === id)
      if (
        !active ||
        !api.isCurrent() ||
        !operation ||
        operation.phase === "sending" ||
        checking.current.has(id)
      )
        return
      checking.current.add(id)
      update(id, { phase: "checking", message: checkingMessage })
      try {
        const find = async () => {
          try {
            return await api.get<MemberStatus>(`member/operations/${encodeURIComponent(id)}`)
          } catch (error) {
            if (error instanceof RequestError && error.code === "OPERATION_NOT_FOUND") return
            throw error
          }
        }
        let result = await find()
        if (closeUnstarted && !result) result = await find()
        if (closeUnstarted && (!result || result.state === "prepared"))
          result = await api.post<MemberStatus>("member/operations/close-if-unstarted", {
            operationId: id,
            path: operation.path,
          })
        if (!api.isCurrent()) return
        if (
          (result?.operationId && result.operationId !== id) ||
          (result?.path && result.path !== operation.path)
        )
          throw new RequestError("回执与原操作不一致。", "OPERATION_CONFLICT")

        const label = memberWriteLabels[operation.path]
        if (
          result &&
          (["succeeded", "cancelled", "failed"].includes(result.state) ||
            (result.state === "partially_succeeded" && !result.uncertain))
        ) {
          update(id)
          refresh()
          if (result.state === "succeeded") {
            notify(`${label}已确认。`)
            if (operation.path === "member/addresses/save") {
              const sameOperation = result.operationId === id && result.path === operation.path
              operation.onAddressSaved?.(sameOperation ? result : {})
            }
          } else if (result.state === "partially_succeeded")
            notify(result.message || "部分操作已成功，请查看最新列表。")
          else
            notify(
              result.message ||
                (result.state === "cancelled"
                  ? "原操作未发送，可以重新操作。"
                  : `${label}未成功。`),
            )
        } else {
          const targets = parseTargets(operation.path, result?.pendingTargets)
          update(id, {
            ...(result ? { targets } : {}),
            phase: "pending",
            message:
              result?.message ||
              (result?.state === "partially_succeeded"
                ? "部分操作已成功，其余结果待确认。"
                : result?.state === "prepared" || result?.state === "dispatching"
                  ? "操作仍在处理中，请稍后查询。"
                  : pendingMessage),
          })
          if (result?.state === "partially_succeeded") refresh()
        }
      } catch (error) {
        if (api.isCurrent()) update(id, { phase: "pending", message: errorText(error) })
      } finally {
        checking.current.delete(id)
      }
    },
    [active, api, notify, refresh, update],
  )

  useEffect(() => {
    if (!active) return
    for (const entry of current.current) void check(entry.id)
  }, [active, check])

  function available() {
    return active && api.isCurrent() && !sending.current
  }

  function canWrite(path: MemberWritePath, body: MemberInput) {
    const targets = writeTargets(path, body)
    return available() && !!targets?.length && !conflicts(current.current, category(path), targets)
  }

  function canCheckout(items: CartKey[], addressId?: string) {
    return (
      available() &&
      !conflicts(current.current, "cart", items) &&
      (!addressId || !conflicts(current.current, "addresses", [{ id: addressId }]))
    )
  }

  async function write<T>(
    path: MemberWritePath,
    body: MemberInput,
    onAddressSaved?: (result: AddressSaveResult) => void,
  ): Promise<T> {
    if (!canWrite(path, body))
      throw new RequestError("此项目有操作待核对。", "OPERATION_IN_PROGRESS")
    const id = newOperationId()
    save(
      [
        ...current.current,
        { id, path, targets: writeTargets(path, body), phase: "sending", message: "", onAddressSaved },
      ],
      true,
    )
    sending.current = true
    setBusy(true)
    try {
      let result: T
      try {
        result = await api.post<T>(path, { ...body, operationId: id })
      } finally {
        sending.current = false
        if (api.isCurrent()) setBusy(false)
      }
      api.requireCurrent()
      const outcome = result as WriteOutcome | undefined
      if (path === "member/coupons/claim" && outcome?.ok !== true)
        throw new RequestError("领券回执格式不正确。", "INVALID_RESPONSE", undefined, true)
      if (path === loanReturnPath && outcome?.ok !== true)
        throw new RequestError("预约还书回执格式不正确。", "INVALID_RESPONSE", undefined, true)
      const renewal = path === "member/loans/renew"
      const pendingRenewals = renewal ? parseTargets(path, outcome?.pendingTargets) : undefined
      if (
        renewal &&
        (!pendingRenewals || !Array.isArray(outcome?.items) || outcome.items.length !== body.items?.length)
      )
        throw new RequestError("续借回执格式不正确。", "INVALID_RESPONSE", undefined, true)
      refresh()
      const failure = outcome?.failed
      if (failure?.uncertain || pendingRenewals?.length) {
        const targets = renewal ? pendingRenewals : parseTargets(path, [failure?.action])
        update(id, { phase: "pending", ...(targets ? { targets } : {}) })
        void check(id, false)
      } else update(id)
      return result
    } catch (error) {
      if (!api.isCurrent()) throw error
      if (
        error instanceof RequestError &&
        !["MEMBER_TARGET_PENDING", "OPERATION_IN_PROGRESS"].includes(error.code) &&
        error.dispatchState !== "not_dispatched" &&
        (error.transport || ambiguousCodes.has(error.code))
      ) {
        update(id, { phase: "pending" })
        void check(id, false)
        throw new RequestError(pendingMessage, "ACTION_UNCONFIRMED", id)
      }
      update(id)
      if (error instanceof RequestError && error.code === "MEMBER_TARGET_PENDING")
        void findConflicts({ [category(path)]: writeTargets(path, body) })
      throw error
    }
  }

  return {
    revision,
    pending: entries.filter((entry) => entry.phase !== "sending"),
    lookups,
    findConflicts,
    dismissLookup,
    busy,
    active,
    canWrite,
    canCheckout,
    write,
    refresh,
    check,
  }
}

export type MemberOperations = ReturnType<typeof useMemberOperations>

function targetLabel(entry: Pending) {
  const { targets = [] } = entry
  const target = targets[0]
  if (!target) return ""
  const name = target.recordId
    ? [`书目 ${target.recordId}`, target.libraryCode, target.volume].filter(Boolean).join(" · ")
    : target.barcode
      ? `图书条码 ${target.barcode}`
      : target.id
        ? `${category(entry.path) === "coupons" ? "优惠券" : "地址"} ${target.id}`
        : "新增地址"
  return targets.length > 1 ? `${name} 等 ${targets.length} 项` : name
}

export function OperationNotice({
  operations,
  onViewReturns,
}: {
  operations: MemberOperations
  onViewReturns?: () => void
}) {
  return (
    <>
      {operations.lookups.map((lookup) => (
        <Notice key={lookup.key}>
          <div className="zsd-spread">
            <span>{lookup.message}</span>
            {!lookup.loading && (
              <div className="zsd-wrap">
                <Button
                  variant="outline"
                  disabled={!operations.active}
                  onClick={() => void operations.findConflicts(lookup.targets)}
                >
                  重新查找原操作
                </Button>
                <Button variant="ghost" onClick={() => operations.dismissLookup(lookup.key)}>
                  关闭
                </Button>
              </div>
            )}
          </div>
        </Notice>
      ))}
      {operations.pending.map((entry) => (
        <Notice key={entry.id}>
          <div className="zsd-spread">
            <span>
              {[memberWriteLabels[entry.path], targetLabel(entry), entry.message]
                .filter(Boolean)
                .join(" · ")}
            </span>
            <div className="zsd-wrap">
              {entry.path === loanReturnPath && onViewReturns && (
                <Button variant="outline" onClick={onViewReturns}>查看还回单</Button>
              )}
              <Button
                variant="outline"
                disabled={!operations.active || entry.phase === "checking"}
                onClick={() => void operations.check(entry.id)}
              >
                {entry.phase === "checking" ? "正在核对…" : "核对操作结果"}
              </Button>
            </div>
          </div>
        </Notice>
      ))}
    </>
  )
}
