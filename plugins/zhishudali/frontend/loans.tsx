import { useCallback, useState } from "react"
import { Badge } from "@shared/components/ui/badge"
import { useResource, type createApi } from "./api"
import { BookListSkeleton } from "./catalog"
import { displayVolume } from "./library-model"
import { loanReturnPath, memberWriteError, sameLoan, type MemberOperations } from "./member-operations"
import type { Loan, LoanKey, LoanList, LoanRenewal, LoanRenewResult } from "./types"
import { Button, CheckRow, Cover, PersonalEmptyState, Retry, useScrollPosition } from "./ui"

const renewPath = "member/loans/renew"
const statuses: Record<Loan["status"], string> = {
  on_loan: "借阅中",
  renewed: "已续借",
  overdue: "已逾期",
  unknown: "状态待确认",
}

function loanKey(loan: Loan): LoanKey | undefined {
  const { barcode, loanDate, dueDate, renewCount } = loan
  if (loanDate && dueDate && renewCount != null) return { barcode, loanDate, dueDate, renewCount }
}

function resultLabel(result: LoanRenewal) {
  switch (result.state) {
    case "failed":
      return result.message || "续借失败。"
    case "uncertain":
      return "续借结果待核对。"
    case "not_submitted":
      return result.message || "本册尚未提交续借。"
    case "succeeded":
      return ""
  }
}

export type ReturnDraft = { items: LoanKey[]; anchor: HTMLElement; clearSelection: () => void }

export function LoansPane({
  api,
  active,
  operations,
  notify,
  onReturn,
}: {
  api: ReturnType<typeof createApi>
  active: boolean
  operations: MemberOperations
  notify: (message: string) => void
  onReturn: (draft: ReturnDraft) => void
}) {
  const revision = operations.revision
  const load = useCallback(() => api.get<LoanList>("member/loans"), [api, revision])
  const resource = useResource(load, active)
  const loans = resource.data?.items ?? []
  const limit = resource.data?.maxRenewBatch ?? 0
  const returnLimit = resource.data?.maxReturnBatch ?? 0
  const { ref, onScroll } = useScrollPosition(active)
  const [selection, setSelection] = useState<LoanKey[]>([])
  const [batch, setBatch] = useState<{ requested: LoanKey[]; items: LoanRenewal[] }>()
  const [renewing, setRenewing] = useState(false)

  const pending = operations.pending.filter(
    (entry) => entry.path === renewPath || entry.path === loanReturnPath,
  )
  const locked = pending.flatMap((entry) => entry.targets ?? [])
  const hasUnknownTargets = pending.some((entry) => entry.targets === undefined)
  const incomplete = new Set<string>()
  const selectable = new Map<string, LoanKey>()
  const byBarcode = new Map(loans.map((loan) => [loan.barcode, loan]))
  for (const loan of loans) {
    const key = loanKey(loan)
    if (!key) {
      incomplete.add(loan.barcode)
      continue
    }
    if (!hasUnknownTargets && !locked.some((target) => sameLoan(target, key))) selectable.set(key.barcode, key)
  }
  const chosen = selection.filter((previous) => {
    const current = selectable.get(previous.barcode)
    return (
      current?.loanDate === previous.loanDate &&
      current.dueDate === previous.dueDate &&
      current.renewCount === previous.renewCount
    )
  })
  const selected = new Set(chosen.map((loan) => loan.barcode))
  const selectionLimit = Math.min(selectable.size, limit)
  const ready = active && !resource.loading && !resource.error && !renewing && !operations.busy

  const requested = new Map(batch?.requested.map((loan) => [loan.barcode, loan]))
  const outcomes = new Map(
    batch?.items.map((outcome) => {
      const previous = requested.get(outcome.barcode)
      const latest = byBarcode.get(outcome.barcode)
      const confirmed =
        outcome.state === "uncertain" &&
        previous &&
        latest?.loanDate === previous.loanDate &&
        latest.renewCount != null &&
        latest.renewCount > previous.renewCount
      return [outcome.barcode, confirmed ? { ...outcome, state: "succeeded" as const } : outcome]
    }),
  )
  function toggle(key: LoanKey, checked: boolean) {
    if (checked && chosen.length < limit) setSelection([...chosen, key])
    else if (!checked) setSelection(chosen.filter((item) => item.barcode !== key.barcode))
  }

  const body = { items: chosen }
  const canRenew = ready && operations.canWrite(renewPath, body)
  const overReturnLimit = returnLimit > 0 && chosen.length > returnLimit
  const canReturn = ready && returnLimit > 0 && !overReturnLimit && operations.canWrite(loanReturnPath, body)
  async function renew() {
    if (!canRenew) return
    setRenewing(true)
    setBatch(undefined)
    try {
      const result = await operations.write<LoanRenewResult>(renewPath, body)
      if (!api.isCurrent()) return
      setSelection([])
      setBatch({ requested: chosen, items: result.items })
      const summary = [
        ["succeeded", "续借成功"],
        ["failed", "续借失败"],
        ["uncertain", "待核对"],
        ["not_submitted", "未提交"],
      ]
        .flatMap(([state, label]) => {
          const count = result.items.filter((item) => item.state === state).length
          return count ? [`${label} ${count} 册`] : []
        })
        .join("，")
      if (summary) notify(`${summary}。`)
    } catch (cause) {
      if (api.isCurrent()) {
        const message = memberWriteError(cause)
        if (message) notify(message)
        resource.refresh()
      }
    } finally {
      if (api.isCurrent()) setRenewing(false)
    }
  }

  return (
    <div className="zsd-pane zsd-loans">
      <div className="zsd-scroll zsd-personal-content" ref={ref} onScroll={onScroll}>
        <div className="zsd-section-head">
          <h2>当前借阅</h2>
          {resource.data && <p className="zsd-muted">共 {loans.length} 册</p>}
        </div>
        {resource.loading && !resource.data && <BookListSkeleton rows label="正在读取当前借阅" />}
        {resource.error && <Retry message={resource.error} onRetry={resource.refresh} />}
        {resource.data && !loans.length && <PersonalEmptyState title="暂无借阅中的图书" />}
        {loans.length > 0 && (
          <ul className="zsd-loan-list" role="list">
            {loans.map((loan) => {
              const { barcode, title, author, dueDate, status } = loan
              const volume = displayVolume(loan.volume)
              const key = selectable.get(barcode)
              const checked = selected.has(barcode)
              const outcome = requested.get(barcode)?.loanDate === loan.loanDate ? outcomes.get(barcode) : undefined
              const message = outcome
                ? resultLabel(outcome)
                : incomplete.has(barcode) && "借阅信息不完整，暂时无法续借。"
              return (
                <li key={barcode} className="zsd-loan-row" data-status={status}>
                  <CheckRow
                    className="zsd-cart-check"
                    aria-label={`选择${title || "未命名图书"}（${barcode}）`}
                    checked={checked}
                    disabled={!ready || !key || (!checked && chosen.length >= limit)}
                    onCheckedChange={(value) => key && toggle(key, value === true)}
                  />
                  <Cover url={loan.cover} className="zsd-loan-cover" />
                  <div className="zsd-loan-copy">
                    <h3>
                      {title || "未命名图书"}
                      {volume && volume !== "全册" && (
                        <span className="zsd-cart-volume"> · {volume}</span>
                      )}
                    </h3>
                    {author && <p className="zsd-muted">{author}</p>}
                    <p className="zsd-muted">
                      图书条码 <span>{barcode}</span>
                    </p>
                    <p className="zsd-loan-due">
                      {dueDate ? (
                        <>
                          到期日期 <time dateTime={dueDate}>{dueDate}</time>
                        </>
                      ) : (
                        "到期日期未提供"
                      )}
                    </p>
                    {message && <p className="zsd-loan-message">{message}</p>}
                  </div>
                  <Badge variant="secondary" className="zsd-loan-status">
                    {statuses[status]}
                  </Badge>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {loans.length > 0 && (
        <div className="zsd-cart-footer zsd-loan-footer">
          {overReturnLimit && (
            <p className="zsd-loan-message zsd-loan-limit" role="status">
              单次最多预约归还 {returnLimit} 册，请取消选择 {chosen.length - returnLimit} 册。
            </p>
          )}
          <CheckRow
            checked={chosen.length > 0 && (chosen.length === selectionLimit || "indeterminate")}
            disabled={!ready || !selectionLimit}
            onCheckedChange={(value) =>
              setSelection(value === true ? [...selectable.values()].slice(0, limit) : [])
            }
          >
            {selectable.size > limit ? `选满 ${limit} 册` : "全选"}
          </CheckRow>
          <span className="zsd-muted" aria-live="polite">
            已选 <strong>{chosen.length}</strong> 册
          </span>
          <div className="zsd-loan-actions">
            <Button
              disabled={!canRenew}
              aria-busy={renewing || undefined}
              onClick={() => void renew()}
            >
              {renewing ? "续借中…" : "续借"}
            </Button>
            <Button
              variant="outline"
              disabled={!canReturn}
              onClick={(event) => onReturn({
                items: chosen,
                anchor: event.currentTarget,
                clearSelection: () => setSelection([]),
              })}
            >
              预约还书
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
