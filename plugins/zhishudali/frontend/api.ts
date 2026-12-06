import { useCallback, useEffect, useRef, useState } from "react"
import type { PluginContext } from "@plugin-sdk/index"
import { PAGE_SIZE, type Page } from "./types"

type Failure = { code: string; message: string; operationId?: string; receiptId?: string }
type Result<T> = { ok: true; data: T } | { ok: false; error: Failure }

type ApiScope = {
  bindingRevision: number
  isCurrent: () => boolean
  onError: (code: string) => void
}

export class RequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly operationId?: string,
    readonly transport = false,
    readonly receiptId?: string,
    readonly dispatchState?: "not_dispatched",
  ) {
    super(message)
  }
}

class RetiredScopeError extends Error {
  constructor() {
    super("图书馆账号已改变，请重新确认操作。")
  }
}

export function createApi(context: PluginContext, scope?: ApiScope) {
  const isCurrent = () => !context.signal.aborted && (scope?.isCurrent() ?? true)
  const requireCurrent = () => {
    if (!isCurrent()) throw new RetiredScopeError()
  }

  async function request<T>(path: string, body?: unknown): Promise<T> {
    requireCurrent()
    let result: Result<T>
    try {
      result = await context.api<Result<T>>(
        scope ? `binding/${scope.bindingRevision}/${path}` : path,
        body === undefined ? { method: "GET" } : { method: "POST", body },
      )
    } catch (error) {
      requireCurrent()
      const failure = error as { code?: unknown; message?: unknown; dispatchState?: unknown } | null
      const code = typeof failure?.code === "string" ? failure.code : undefined
      if (code) scope?.onError(code)
      requireCurrent()
      if (error instanceof RequestError) throw error
      const notDispatched = failure?.dispatchState === "not_dispatched"
      throw new RequestError(
        (code || notDispatched) && typeof failure?.message === "string"
          ? failure.message
          : "请求未能完成，请检查连接后再试。",
        code || "CONNECTION",
        undefined,
        !notDispatched,
        undefined,
        notDispatched ? "not_dispatched" : undefined,
      )
    }
    requireCurrent()
    if (result?.ok === true && result.data != null) return result.data
    if (result?.ok === false && result.error?.code) {
      const { code, message, operationId, receiptId } = result.error
      scope?.onError(code)
      requireCurrent()
      throw new RequestError(message, code, operationId, false, receiptId)
    }
    throw new RequestError("服务返回异常，请稍后再试。", "INVALID_RESPONSE", undefined, true)
  }
  return {
    isCurrent,
    requireCurrent,
    get: <T>(path: string) => request<T>(path),
    post: <T>(path: string, body: unknown) => request<T>(path, body),
  }
}

export type LibraryApi = ReturnType<typeof createApi>
export const errorText = (error: unknown) =>
  error instanceof RequestError || error instanceof RetiredScopeError
    ? error.message
    : "加载失败，请稍后再试。"

export function useResource<T>(load: () => Promise<T>, enabled: boolean) {
  const [revision, setRevision] = useState(0)
  const [state, setState] = useState<{
    source?: typeof load
    revision?: number
    data?: T
    error?: string
    pending?: boolean
  }>({})
  useEffect(() => {
    if (!enabled) return
    let current = true
    setState((previous) => ({
      ...previous,
      source: load,
      revision,
      error: undefined,
      pending: true,
    }))
    void load().then(
      (data) => current && setState({ source: load, revision, data }),
      (error) =>
        current &&
        !(error instanceof RetiredScopeError) &&
        setState((previous) => ({
          ...previous,
          source: load,
          revision,
          error: errorText(error),
          pending: false,
        })),
    )
    return () => {
      current = false
    }
  }, [enabled, load, revision])
  const current = state.source === load && state.revision === revision
  return {
    data: state.data,
    error: current ? state.error : undefined,
    loading: enabled && (!current || !!state.pending),
    refresh: useCallback(() => setRevision((value) => value + 1), []),
  }
}

type PageState<T, Q> = {
  requestId: number
  query?: Q
  items: T[]
  pagination?: Page<T>["pagination"]
  error?: string
  failedPage?: number
  loading: boolean
}

export function usePages<T, Q extends object>(
  api: LibraryApi,
  path: string,
  enabled: boolean,
  initialQuery?: Q,
  pageSize = PAGE_SIZE,
  refreshRevision = 0,
) {
  const [state, setState] = useState<PageState<T, Q>>({ requestId: 0, items: [], loading: false })
  const loadedRevision = useRef<number | undefined>(undefined)
  const lastQuery = useRef<Q | undefined>(undefined)
  const request = useRef(0)
  const load = useCallback(
    async (query: Q, page = 1) => {
      if (!enabled || !api.isCurrent()) return
      lastQuery.current = query
      const current = ++request.current
      setState((previous) => ({
        ...(page === 1 ? { items: [] } : previous),
        requestId: current,
        query,
        loading: true,
        error: undefined,
        failedPage: undefined,
      }))
      try {
        const data = await api.post<Page<T>>(path, { ...query, page, pageSize })
        if (current !== request.current || !api.isCurrent()) return
        setState((previous) => ({
          requestId: current,
          query,
          items: page === 1 ? data.items : [...previous.items, ...data.items],
          pagination: data.pagination,
          loading: false,
        }))
      } catch (error) {
        if (current !== request.current || !api.isCurrent()) return
        setState((previous) => ({
          ...previous,
          loading: false,
          error: errorText(error),
          failedPage: page,
        }))
      }
    },
    [api, enabled, path, pageSize],
  )
  useEffect(() => {
    if (!enabled || !initialQuery || loadedRevision.current === refreshRevision) return
    loadedRevision.current = refreshRevision
    void load(lastQuery.current ?? initialQuery)
  }, [enabled, initialQuery, load, refreshRevision])
  const next = useCallback(() => {
    if (
      state.requestId === request.current &&
      state.query &&
      state.pagination?.hasNextPage &&
      !state.loading &&
      !state.error
    ) {
      void load(state.query, state.pagination.page + 1)
    }
  }, [load, state])
  const reset = useCallback(() => {
    setState({ requestId: ++request.current, items: [], loading: false })
  }, [])
  return {
    ...state,
    submit: load,
    reset,
    retry() {
      if (state.requestId === request.current && state.query && state.failedPage && !state.loading)
        void load(state.query, state.failedPage)
    },
    next,
  }
}

export function newOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return crypto.randomUUID()
  if (!globalThis.crypto?.getRandomValues)
    throw new RequestError("浏览器无法生成操作编号，请更新浏览器后再试。", "NO_CRYPTO")
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-")
}
