import {
  Component,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { Button } from "@shared/components/ui/button"
import { Skeleton } from "@shared/components/ui/skeleton"
import { ApiError, runtime } from "../lib/runtime"
import { mountPlugin } from "./loader"
import { hasPageTab, pluginError, pluginReason, pluginStore, usePlugins } from "./store"
import type { Child } from "../domain/types"

export class PluginBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <section className="plugin-placeholder">
        <h1>应用暂时无法显示</h1>
        <p>请稍后重新打开应用。</p>
        <Button onClick={() => runtime.setView("calendar")}>返回日历</Button>
      </section>
    ) : (
      this.props.children
    )
  }
}

type PluginSession = {
  controller: AbortController
  handle?: Awaited<ReturnType<typeof mountPlugin>>
}

export function PluginPage({
  pluginId,
  actorId,
  child,
  epoch,
  notify,
  active,
}: {
  pluginId: string
  actorId: string
  child: Child
  epoch: number
  notify: (message: string) => void
  active: boolean
}) {
  const { id: childId, name, role, archived, membershipVersion } = child
  const state = usePlugins()
  const plugin =
    state.childId === childId && state.epoch === epoch
      ? state.plugins.find((item) => item.id === pluginId)
      : undefined
  const section = useRef<HTMLElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const notifyRef = useRef(notify)
  const activeRef = useRef(active)
  const session = useRef<PluginSession | null>(null)
  const scrolls = useRef(new WeakMap<HTMLElement, { top: number; left: number }>())
  notifyRef.current = notify
  const pageActive = active && state.confirmed
  activeRef.current = pageActive
  const [failure, setFailure] = useState("")
  const [requiresReload, setRequiresReload] = useState(false)
  const [loading, setLoading] = useState(false)
  const [mounted, setMounted] = useState(false)
  const [retry, setRetry] = useState(0)
  const [entryCheck, setEntryCheck] = useState(0)
  useEffect(() => {
    if (!active) return
    let cancel = false
    void pluginStore.refresh().finally(() => {
      if (!cancel) setEntryCheck((value) => value + 1)
    })
    return () => {
      cancel = true
    }
  }, [active, actorId, childId, epoch, pluginId])
  const awaitingEntry = active && entryCheck === 0
  const canRetain = entryCheck > 0 && !archived && !!plugin && hasPageTab(plugin, childId)
  const configRevision = plugin?.configRevision
  const mountScope = useMemo(
    () =>
      canRetain && configRevision !== undefined
        ? {
            actorId,
            child: { id: childId, name, role, membershipVersion },
            epoch,
            pluginId,
            configRevision,
          }
        : null,
    [canRetain, actorId, childId, name, role, membershipVersion, epoch, pluginId, configRevision],
  )
  const readyToLoad =
    !!mountScope &&
    state.confirmed &&
    plugin?.effectiveEnabled === true &&
    plugin.operationState === "ready"
  const showPage = !!mountScope && state.confirmed && (readyToLoad || mounted)
  useLayoutEffect(() => {
    const node = section.current
    if (!node) return
    const remember = (event: Event) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (!scrolls.current.has(target)) target.dataset.pluginScrollPosition = ""
      scrolls.current.set(target, { top: target.scrollTop, left: target.scrollLeft })
    }
    node.addEventListener("scroll", remember, true)
    return () => node.removeEventListener("scroll", remember, true)
  }, [])
  useLayoutEffect(() => {
    session.current?.handle?.setActive(pageActive)
    const node = section.current
    if (!pageActive || !node) return
    const restore = (element: HTMLElement) => {
      const position = scrolls.current.get(element)
      if (!position) return
      element.scrollTop = position.top
      element.scrollLeft = position.left
    }
    restore(node)
    node.querySelectorAll<HTMLElement>("[data-plugin-scroll-position]").forEach(restore)
  }, [pageActive])
  useLayoutEffect(() => {
    setMounted(false)
    return () => {
      const current = session.current
      session.current = null
      current?.controller.abort()
    }
  }, [mountScope, retry])
  useLayoutEffect(() => {
    if (session.current) return
    setFailure("")
    setRequiresReload(false)
    if (!mountScope || !readyToLoad || !host.current) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    const attempt: PluginSession = { controller }
    session.current = attempt
    setLoading(true)
    void mountPlugin({
      ...mountScope,
      host: host.current,
      signal: controller.signal,
      notify: (message) => notifyRef.current(message),
      onDevelopmentChange: () => setRetry((value) => value + 1),
      onDevelopmentError: (message) => setFailure(message),
    })
      .then((handle) => {
        if (controller.signal.aborted) handle.dispose()
        else {
          attempt.handle = handle
          handle.setActive(activeRef.current)
          setMounted(true)
          setLoading(false)
        }
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        session.current = null
        controller.abort()
        setLoading(false)
        setRequiresReload(
          error instanceof ApiError &&
            ["plugin_frontend_incompatible", "plugin_module_load_failed"].includes(error.code),
        )
        if (!(error instanceof ApiError && error.kind === "stale")) setFailure(pluginError(error))
        void pluginStore.refresh()
      })
    return () => {
      // A release change can restart an unfinished load. The mounted page belongs to its scope.
      if (!attempt.handle && session.current === attempt) {
        session.current = null
        controller.abort()
      }
    }
  }, [mountScope, readyToLoad, plugin?.releaseId, plugin?.version, retry])
  return (
    <section
      ref={section}
      className="plugin-page"
      aria-label={plugin?.name || "应用"}
      hidden={!active}
      inert={!active}
      aria-hidden={active ? undefined : true}
    >
      {!showPage ? (
        <div className="plugin-placeholder" role="status">
          <h2>
            {awaitingEntry || state.loading
              ? "正在读取应用状态…"
              : !state.confirmed
                ? "应用状态未确认"
                : plugin?.operationState === "updating"
                  ? "应用更新中"
                  : "应用暂不可用"}
          </h2>
          <p>
            {awaitingEntry
              ? "正在确认当前应用是否可继续使用。"
              : !state.confirmed
                ? state.error || "请先刷新确认应用状态，再使用应用。"
                : plugin
                  ? pluginReason(plugin) || "应用已停用或当前儿童不可使用，请在应用管理中查看。"
                  : state.error || "请在应用管理中查看最新状态。"}
          </p>
          {!awaitingEntry && (
            <Button variant="outline" onClick={() => void pluginStore.refresh()}>
              刷新状态
            </Button>
          )}
        </div>
      ) : failure ? (
        <div className="plugin-placeholder" role="alert">
          <h2>应用加载失败</h2>
          <p>{failure}</p>
          <Button
            variant="outline"
            onClick={() => {
              if (requiresReload) {
                window.location.reload()
                return
              }
              void pluginStore.refresh()
              setRetry((value) => value + 1)
            }}
          >
            {requiresReload ? "刷新页面" : "重试"}
          </Button>
        </div>
      ) : loading ? (
        <div role="status" className="plugin-loading" aria-busy="true">
          <p className="sr-only">正在加载应用…</p>
          <div className="plugin-loading-bar">
            <Skeleton className="h-8 w-36" />
            <Skeleton className="h-8 w-24" />
          </div>
          <div className="plugin-loading-tools">
            <Skeleton className="h-9 w-48" />
            <Skeleton className="h-9 w-32" />
            <Skeleton className="ml-auto h-9 w-20" />
          </div>
          <div className="plugin-loading-grid">
            {Array.from({ length: 4 }, (_, index) => (
              <Skeleton key={index} className="plugin-loading-card" />
            ))}
          </div>
        </div>
      ) : null}
      <div
        ref={host}
        className="plugin-host"
        hidden={!showPage || !!failure}
        aria-busy={loading || undefined}
        inert={loading || undefined}
      />
    </section>
  )
}
