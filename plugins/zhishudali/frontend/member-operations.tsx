import { useCallback, useEffect, useRef, useState } from "react"
import { errorText, newOperationId, RequestError, type LibraryApi } from "./api"
import type { OperationResult } from "./types"
import { Button, Notice } from "./ui"

const memberWriteLabels = {
  "member/favorites/add": "收藏图书",
  "member/favorites/remove": "取消收藏",
  "member/cart/add": "加入借书车",
  "member/cart/remove": "移除图书",
  "member/addresses/save": "保存地址",
  "member/addresses/default": "设置默认地址",
  "member/addresses/remove": "删除地址",
}

type MemberWritePath = keyof typeof memberWriteLabels
type Operation = { id: string; path: MemberWritePath; label: string }
type Pending = Operation & { message: string }
type WriteOutcome = { failed?: { message?: string; uncertain?: boolean } }

const pendingMessage = "暂未确认操作结果。"
const checkingMessage = "正在查询原操作结果…"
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

function readStoredOperation(key: string): Pending | undefined {
  try {
    const stored = sessionStorage.getItem(key)
    if (!stored) return
    const { id, path, label } = JSON.parse(stored) as Operation
    if (
      typeof id === "string" &&
      /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) &&
      typeof path === "string" &&
      Object.hasOwn(memberWriteLabels, path) &&
      label === memberWriteLabels[path]
    )
      return { id, path, label, message: checkingMessage }
  } catch {
    // An unavailable or invalid journal does not provide an operation to recover.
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
  const [revision, setRevision] = useState(0)
  const [pending, setPending] = useState(() => readStoredOperation(storageKey))
  const [busy, setBusy] = useState(false)
  const pendingRef = useRef<Pending | undefined>(pending)
  const lock = useRef(false)
  const refresh = useCallback(() => setRevision((value) => value + 1), [])

  const updatePending = useCallback((value?: Pending) => {
    pendingRef.current = value
    setPending(value)
  }, [])

  const clearPending = useCallback(() => {
    try {
      sessionStorage.removeItem(storageKey)
    } catch {
      // A retained identifier can still be checked against its final server state.
    }
    updatePending(undefined)
  }, [storageKey, updatePending])

  const checkResult = useCallback(
    async (operation: Operation, closeUnstarted: boolean) => {
      updatePending({ ...operation, message: checkingMessage })
      try {
        const find = async () => {
          try {
            return await api.get<OperationResult>(
              `member/operations/${encodeURIComponent(operation.id)}`,
            )
          } catch (error) {
            if (error instanceof RequestError && error.code === "OPERATION_NOT_FOUND") return
            throw error
          }
        }
        let result = await find()
        if (closeUnstarted && !result) result = await find()
        if (closeUnstarted && (!result || result.state === "prepared")) {
          result = await api.post<OperationResult>("member/operations/close-if-unstarted", {
            operationId: operation.id,
            path: operation.path,
          })
        }
        if (!api.isCurrent()) return
        switch (result?.state) {
          case "succeeded":
          case "cancelled":
          case "failed":
          case "partially_succeeded":
            refresh()
            if (result.state === "partially_succeeded" && result.uncertain) {
              updatePending({ ...operation, message: "部分操作已成功，其余结果待确认。" })
            } else {
              clearPending()
              notify(
                {
                  succeeded: `${operation.label}已确认。`,
                  cancelled: result.message || "原操作未发送，可以重新操作。",
                  failed: result.message || `${operation.label}未成功。`,
                  partially_succeeded: "部分操作已成功，请查看最新列表。",
                }[result.state],
              )
            }
            break
          default:
            updatePending({
              ...operation,
              message:
                result?.message ||
                (result?.state === "prepared" || result?.state === "dispatching"
                  ? "操作仍在处理中，请稍后查询。"
                  : pendingMessage),
            })
        }
      } catch (error) {
        if (api.isCurrent()) updatePending({ ...operation, message: errorText(error) })
      }
    },
    [api, clearPending, notify, refresh, updatePending],
  )

  const check = useCallback(async () => {
    const operation = pendingRef.current
    if (!active || !api.isCurrent() || !operation || lock.current) return
    lock.current = true
    setBusy(true)
    try {
      await checkResult(operation, true)
    } finally {
      lock.current = false
      if (api.isCurrent()) setBusy(false)
    }
  }, [active, api, checkResult])

  useEffect(() => {
    void check()
  }, [check])

  function canWrite() {
    return active && api.isCurrent() && !lock.current && !pendingRef.current
  }

  async function send<T>(operation: Operation, body: object): Promise<T> {
    const { id, path, label } = operation
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ id, path, label }))
    } catch {
      throw new RequestError(
        "浏览器无法保留操作编号，请开启会话存储后再试。",
        "STORAGE_UNAVAILABLE",
      )
    }
    lock.current = true
    setBusy(true)
    try {
      const result = await api.post<T>(path, { ...body, operationId: id })
      api.requireCurrent()
      const outcome = result as WriteOutcome | undefined
      refresh()
      if (outcome?.failed?.uncertain) await checkResult(operation, false)
      else clearPending()
      return result
    } catch (error) {
      if (!api.isCurrent()) throw error
      if (
        error instanceof RequestError &&
        error.dispatchState !== "not_dispatched" &&
        (error.transport || ambiguousCodes.has(error.code))
      ) {
        await checkResult(operation, false)
        throw new RequestError(pendingMessage, "ACTION_UNCONFIRMED", id)
      }
      clearPending()
      throw error
    } finally {
      lock.current = false
      if (api.isCurrent()) setBusy(false)
    }
  }

  async function write<T>(path: MemberWritePath, body: object): Promise<T> {
    if (!canWrite()) throw new RequestError("请先核对上一项操作。", "OPERATION_IN_PROGRESS")
    return send<T>({ id: newOperationId(), path, label: memberWriteLabels[path] }, body)
  }

  return {
    revision,
    pending,
    busy,
    active,
    blocked: !active || busy || !!pending,
    canWrite,
    write,
    refresh,
    check,
  }
}

export type MemberOperations = ReturnType<typeof useMemberOperations>

export function OperationNotice({ operations }: { operations: MemberOperations }) {
  return operations.pending ? (
    <Notice>
      <div className="zsd-spread">
        <span>
          {operations.pending.label} · {operations.pending.message}
        </span>
        <Button
          variant="outline"
          disabled={!operations.active || operations.busy}
          onClick={() => void operations.check()}
        >
          {operations.busy ? "正在核对…" : "核对操作结果"}
        </Button>
      </div>
    </Notice>
  ) : null
}
