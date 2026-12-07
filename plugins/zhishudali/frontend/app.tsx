import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { BookOpen, CircleUserRound, Search, UserRound } from "lucide-react"
import type { PluginContext } from "@plugin-sdk/index"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@shared/components/ui/tabs"
import { LibraryAccount } from "./account"
import { createApi, errorText, useResource } from "./api"
import { FindPane, SearchPane, type OpenBook } from "./catalog"
import { Detail } from "./detail"
import { OperationNotice, useMemberOperations } from "./member-operations"
import { MyPane } from "./personal"
import { useReceipts } from "./receipts"
import type { BookSelection, Items, Library, SessionStatus } from "./types"
import { Button, Loading, Retry, SurfaceContext } from "./ui"
import "./utilities.css"
import "./style.css"

const tabs = [
  { id: "find", label: "找书", icon: BookOpen },
  { id: "search", label: "全库搜索", icon: Search },
  { id: "my", label: "我的", icon: UserRound },
] as const
type Page = (typeof tabs)[number]["id"]
const libraryErrors = new Set(["AUTH_EXPIRED", "RECONNECT_REQUIRED", "BINDING_CHANGED"])
const emptyLibraries: Library[] = []

type Binding = { bindingRevision: number; generation: number }

function LibraryWorkspace({
  context,
  scope,
  page,
  active,
  isCurrentBinding,
  onSessionError,
}: {
  context: PluginContext
  scope: Binding
  page: Page
  active: boolean
  isCurrentBinding: (scope: Binding) => boolean
  onSessionError: (scope: Binding, code: string) => void
}) {
  const api = useMemo(
    () =>
      createApi(context, {
        bindingRevision: scope.bindingRevision,
        isCurrent: () => isCurrentBinding(scope),
        onError: (code) => {
          if (libraryErrors.has(code)) onSessionError(scope, code)
        },
      }),
    [context, isCurrentBinding, onSessionError, scope],
  )
  const notify = useCallback(
    (message: string) => {
      if (api.isCurrent() && context.isActive()) context.notify(message)
    },
    [api, context],
  )
  const [detail, setDetail] = useState<{ selection: BookSelection; anchor: HTMLElement }>()
  const loadLibraries = useCallback(() => api.get<Items<Library>>("catalog/libraries"), [api])
  const libraryList = useResource(loadLibraries, active && (page !== "find" || Boolean(detail)))
  const libraries = libraryList.data?.items ?? emptyLibraries
  const operations = useMemberOperations(
    api,
    notify,
    active,
    context.child.id,
    scope.bindingRevision,
  )
  const receipts = useReceipts(api, active, operations.refresh, context.child.id, scope.bindingRevision)
  const openBook: OpenBook = (selection, anchor) => setDetail({ selection, anchor })

  return (
    <>
      {page !== "my" && (operations.pending.length > 0 || operations.lookups.length > 0) && (
        <div className="zsd-operation">
          <OperationNotice operations={operations} />
        </div>
      )}
      <TabsContent value="find" forceMount hidden={page !== "find"} className="zsd-tab-panel">
        <FindPane api={api} active={active && page === "find"} openBook={openBook} />
      </TabsContent>
      <TabsContent value="search" forceMount hidden={page !== "search"} className="zsd-tab-panel">
        <SearchPane
          api={api}
          active={active && page === "search"}
          libraries={libraries}
          openBook={openBook}
          libraryError={libraryList.error}
          librariesLoading={libraryList.loading}
          reloadLibraries={libraryList.refresh}
          operations={operations}
          notify={notify}
        />
      </TabsContent>
      <TabsContent value="my" forceMount hidden={page !== "my"} className="zsd-tab-panel">
        <MyPane
          api={api}
          active={active && page === "my"}
          libraries={libraries}
          operations={operations}
          receipts={receipts}
          openBook={openBook}
          notify={notify}
        />
      </TabsContent>
      {detail && (
        <Detail
          api={api}
          active={active}
          selection={detail.selection}
          libraries={libraries}
          operations={operations}
          returnFocus={detail.anchor}
          onClose={() => setDetail(undefined)}
          notify={notify}
        />
      )}
    </>
  )
}

function AppScope({ context }: { context: PluginContext }) {
  const [active, setActive] = useState(() => context.isActive())
  const [connection, setConnection] = useState<{ session: SessionStatus; scope?: Binding }>()
  const session = connection?.session
  const scope = connection?.scope
  const [statusError, setStatusError] = useState("")
  const [checking, setChecking] = useState(true)
  const [page, setPage] = useState<Page>("find")
  const [account, setAccount] = useState<HTMLElement>()
  const request = useRef(0)
  const currentScope = useRef<Binding | undefined>(undefined)
  const generation = useRef(0)
  const api = useMemo(() => createApi(context), [context])
  const surface = useMemo(() => ({ active, context }), [active, context])
  const isCurrentBinding = useCallback((scope: Binding) => currentScope.current === scope, [])

  const applySession = useCallback((next: SessionStatus) => {
    const previous = currentScope.current
    const scope =
      next.status !== "connected"
        ? undefined
        : previous?.bindingRevision === next.bindingRevision
          ? previous
          : { bindingRevision: next.bindingRevision, generation: ++generation.current }
    currentScope.current = scope
    setConnection({ session: next, scope })
    if (!scope) {
      setPage("find")
      setAccount(undefined)
    }
  }, [])

  const refreshStatus = useCallback(async () => {
    const expected = ++request.current
    setChecking(true)
    setStatusError("")
    try {
      const next = await api.get<SessionStatus>("auth/status")
      if (request.current !== expected || context.signal.aborted) return
      applySession(next)
    } catch (error) {
      if (request.current === expected && !context.signal.aborted) setStatusError(errorText(error))
    } finally {
      if (request.current === expected && !context.signal.aborted) setChecking(false)
    }
  }, [api, applySession, context])

  const onSessionError = useCallback(
    (scope: Binding, code: string) => {
      if (currentScope.current !== scope || context.signal.aborted) return
      currentScope.current = undefined
      request.current += 1
      setConnection(
        (current) => current && { session: { ...current.session, status: "reconnect_required" } },
      )
      setChecking(false)
      setPage("find")
      setAccount(undefined)
      if (code === "BINDING_CHANGED" && context.isActive()) void refreshStatus()
    },
    [context, refreshStatus],
  )

  useLayoutEffect(() => {
    const portal = context.overlay
    const alreadyScoped = portal.classList.contains("zhishudali-ui")
    portal.classList.add("zhishudali-ui")
    return () => {
      currentScope.current = undefined
      request.current += 1
      if (!alreadyScoped) portal.classList.remove("zhishudali-ui")
    }
  }, [context])

  useEffect(() => {
    const unsubscribe = context.onVisibility((next) => {
      setActive(next)
      if (next) void refreshStatus()
    })
    setActive(context.isActive())
    if (context.isActive()) void refreshStatus()
    return () => {
      request.current += 1
      unsubscribe()
    }
  }, [context, refreshStatus])

  function updateSession(next: SessionStatus) {
    if (context.signal.aborted) return
    request.current += 1
    applySession(next)
    setChecking(false)
    setStatusError("")
    setAccount(undefined)
    if (next.status === "connected" && context.isActive() && !context.signal.aborted) {
      context.notify("已登录图书馆账号。")
    }
  }

  const ready = active && !checking && !statusError
  const accountTail = /^\*{4}([A-Za-z0-9]{4})$/.exec(session?.maskedAccount ?? "")?.[1]
  const accountProps = session && {
    active: ready,
    api,
    session,
    statusError,
    refreshStatus,
    onUpdate: updateSession,
  }
  const accountKey = session
    ? [
        session.bindingRevision,
        session.status,
        session.configured,
        session.canManageConnection,
      ].join(":")
    : undefined

  return (
    <SurfaceContext.Provider value={surface}>
      <div className="zhishudali-ui">
        {scope && accountProps ? (
          <>
            <Tabs className="zsd-app" value={page} onValueChange={(next) => setPage(next as Page)}>
              <div className="zsd-nav">
                <TabsList variant="line" className="zsd-main-tabs" aria-label="知书达里">
                  {tabs.map(({ id, label, icon: Icon }) => (
                    <TabsTrigger key={id} value={id}>
                      <Icon data-icon="inline-start" />
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                <Button
                  variant="ghost"
                  size={accountTail ? "default" : "icon"}
                  aria-label={accountTail ? `图书馆账号，尾号 ${accountTail}` : "图书馆账号"}
                  aria-haspopup="dialog"
                  onClick={(event) => setAccount(event.currentTarget)}
                >
                  <CircleUserRound aria-hidden="true" className="size-5" data-icon="inline-start" />
                  {accountTail && <span className="tabular-nums">{accountTail}</span>}
                </Button>
              </div>
              {statusError && (
                <div className="zsd-operation">
                  <Retry message={statusError} onRetry={refreshStatus} />
                </div>
              )}
              <LibraryWorkspace
                key={scope.generation}
                scope={scope}
                context={context}
                page={page}
                active={ready}
                isCurrentBinding={isCurrentBinding}
                onSessionError={onSessionError}
              />
            </Tabs>
            {account && (
              <LibraryAccount
                key={accountKey}
                {...accountProps}
                display="dialog"
                returnFocus={account}
                onClose={() => setAccount(undefined)}
              />
            )}
          </>
        ) : (
          <div className="zsd-app">
            {accountProps ? (
              <LibraryAccount key={accountKey} {...accountProps} display="page" />
            ) : (
              <div className="zsd-scroll zsd-login">
                <div className="zsd-login-panel">
                  {statusError ? (
                    <Retry message={statusError} onRetry={refreshStatus} />
                  ) : (
                    <Loading label="正在读取图书馆账号状态…" />
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </SurfaceContext.Provider>
  )
}

export function App({ context }: { context: PluginContext }) {
  return <AppScope key={`${context.child.id}:${context.releaseId}`} context={context} />
}
