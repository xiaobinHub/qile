import { ApiError, runtime } from "../lib/runtime"
import type { Child } from "../domain/types"
import { pluginBase, pluginClient } from "./client"
import { hasPageTab, pluginStore } from "./store"
import { assertFrontendProtocol, frontendHeaders } from "./protocol"
import type { Plugin, PluginContext, PluginModule, PluginDevelopment, PluginEntry } from "./types"

export function pluginAssetUrl(value: string, pluginId: string, version: string) {
  const url = new URL(value, location.origin)
  const prefix = `/plugin-assets/${encodeURIComponent(pluginId)}/${encodeURIComponent(version)}/`
  const rawPath = value.split(/[?#]/, 1)[0]
  if (
    url.origin !== location.origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith(prefix) ||
    url.pathname === prefix ||
    /[\\\s]/.test(value) ||
    /%2f|%5c|%2e|%25/i.test(rawPath) ||
    rawPath.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("应用资源地址不受支持，请联系管理员。")
  if (url.pathname.endsWith(".js")) url.searchParams.set("v", version)
  return url.href
}

function developmentUrl(value: string, pluginId: string, dev: PluginDevelopment) {
  const prefix = `/__plugin-dev/${encodeURIComponent(pluginId)}/${dev.sessionId}/`
  if (
    !/^[a-zA-Z0-9-]{8,80}$/.test(dev.sessionId) ||
    dev.base !== prefix ||
    !Number.isSafeInteger(dev.revision) ||
    dev.revision < 0 ||
    value !== prefix + "@plugin-entry"
  )
    throw new Error("开发资源地址不正确。")
  return new URL(value, location.origin).href
}

function compiledDevelopmentUrl(value: unknown, base: string) {
  if (typeof value === "string" && value.startsWith(base)) {
    const url = new URL(value, location.origin)
    // Match the proxy pathname without embedding a static asset reference in the bundle.
    if (
      url.origin === location.origin &&
      url.pathname === value &&
      /^__compiled\/entry\.js$/.test(url.pathname.slice(base.length))
    )
      return url.href
  }
  throw new Error("开发资源地址不正确。")
}

function moduleLoadInterrupted(error: unknown) {
  return (
    error instanceof TypeError &&
    /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|failed to load module script/i.test(
      error.message,
    )
  )
}

async function loadPluginModule(
  entryUrl: string,
  dev: PluginDevelopment | undefined,
  assertEntry: () => void,
): Promise<{ module: PluginModule; developmentStyles?: string }> {
  try {
    try {
      return { module: (await import(/* @vite-ignore */ entryUrl)) as PluginModule }
    } catch (error) {
      if (dev?.compiledEntry === undefined || !moduleLoadInterrupted(error)) throw error
      assertEntry()
      const compiledUrl = compiledDevelopmentUrl(dev.compiledEntry, dev.base)
      const preview = (await import(/* @vite-ignore */ compiledUrl)) as PluginModule & {
        developmentStyles?: string
      }
      assertEntry()
      if (typeof preview.developmentStyles !== "string") throw new Error("应用预览资源格式不正确。")
      return { module: preview, developmentStyles: preview.developmentStyles }
    }
  } catch (error) {
    // A fresh document can retry URLs in the browser's failed module graph.
    if (moduleLoadInterrupted(error)) {
      throw new ApiError(
        "应用资源加载中断，请刷新页面后重试。",
        "connection",
        0,
        "plugin_module_load_failed",
      )
    }
    throw error
  }
}

function businessPath(path: string) {
  const relative = path.replace(/^\/(?!\/)/, "")
  if (!relative || /[:#\\\x00-\x20]/.test(relative) || path.startsWith("//"))
    throw new Error("应用请求地址不受支持。")
  const pathname = relative.split("?", 1)[0]
  for (const segment of pathname.split("/")) {
    const decoded = decodeURIComponent(segment)
    if (!decoded || decoded === "." || decoded === ".." || /[/\\%]/.test(decoded))
      throw new Error("应用请求地址不受支持。")
  }
  return relative
}

function stylesheet(href: string, signal: AbortSignal, links: HTMLLinkElement[]) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new ApiError("应用已关闭。", "stale"))
    const link = document.createElement("link")
    link.rel = "stylesheet"
    link.href = href
    links.push(link)
    const finish = (error?: Error) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      link.onload = null
      link.onerror = null
      if (error) {
        link.remove()
        reject(error)
      } else resolve()
    }
    const abort = () => finish(new ApiError("应用已关闭。", "stale"))
    const timer = window.setTimeout(() => finish(new Error("应用样式加载超时，请重试。")), 15000)
    signal.addEventListener("abort", abort, { once: true })
    link.onload = () => finish()
    link.onerror = () => finish(new Error("应用样式加载失败，请重试。"))
    document.head.append(link)
  })
}

function matchesRelease(plugin: Plugin, entry: PluginEntry) {
  return plugin.releaseId === entry.releaseId && plugin.version === entry.version
}

/** Native import cannot be cancelled. Recheck all mount prerequisites before attaching its module. */
export async function mountPlugin(options: {
  host: HTMLElement
  pluginId: string
  child: Pick<Child, "id" | "name" | "role" | "membershipVersion">
  actorId: string
  epoch: number
  configRevision: number
  signal: AbortSignal
  notify: (message: string) => void
  onDevelopmentChange?: () => void
  onDevelopmentError?: (message: string) => void
}): Promise<{ dispose(): void; setActive(active: boolean): void }> {
  const { host, pluginId, child, actorId, epoch, configRevision, signal, notify } = options
  const styleController = new AbortController()
  const links: HTMLLinkElement[] = []
  const root = document.createElement("div")
  root.dataset.pluginRoot = pluginId
  root.className = "plugin-mount"
  let unmount: (() => void) | undefined
  let disposed = false
  let monitor: number | undefined
  let developmentStatus: HTMLElement | undefined
  let compiledStyles: HTMLStyleElement | undefined
  let pageActive = true
  const listeners = new Set<(active: boolean) => void>()
  const childGuards = new Set<() => void>()
  const overlay = document.createElement("div")
  overlay.className = "plugin-overlay"
  overlay.dataset.pluginOverlay = pluginId
  const setActive = (next: boolean) => {
    if (disposed || pageActive === next) return
    pageActive = next
    overlay.hidden = !next
    overlay.inert = !next
    if (
      !next &&
      document.body.style.pointerEvents === "none" &&
      !document.querySelector(".plugin-overlay:not([hidden])")
    )
      document.body.style.pointerEvents = ""
    for (const listener of listeners) {
      try {
        listener(next)
      } catch {
        /* A plugin visibility handler must not block core navigation. */
      }
    }
  }
  const dispose = () => {
    if (disposed) return
    disposed = true
    styleController.abort()
    window.clearTimeout(monitor)
    developmentStatus?.remove()
    compiledStyles?.remove()
    signal.removeEventListener("abort", dispose)
    listeners.clear()
    for (const unregister of childGuards) unregister()
    childGuards.clear()
    try {
      unmount?.()
    } catch {
      /* A faulty plugin disposer must not block core navigation. */
    }
    root.remove()
    overlay.remove()
    links.forEach((link) => link.remove())
  }
  const inactive = (dispatchState?: ApiError["dispatchState"]) =>
    new ApiError("应用上下文已变化。", "stale", 0, "", dispatchState)
  const assertAuthorized = (dispatchState?: ApiError["dispatchState"]) => {
    pluginStore.requireConfirmed(child.id, epoch, dispatchState)
    const { child: currentChild, user } = runtime.getSnapshot()
    const current = pluginStore.getSnapshot().plugins.find((item) => item.id === pluginId)
    if (
      signal.aborted ||
      disposed ||
      !host.isConnected ||
      user?.id !== actorId ||
      user.mustChangePassword ||
      !currentChild ||
      currentChild.archived ||
      currentChild.role !== child.role ||
      currentChild.membershipVersion !== child.membershipVersion ||
      !current ||
      !hasPageTab(current, child.id) ||
      current.configRevision !== configRevision
    )
      throw inactive(dispatchState)
    return current
  }
  const assertReady = () => {
    const current = assertAuthorized()
    if (!current.effectiveEnabled || current.operationState !== "ready")
      throw new Error("应用当前无法加载，请刷新状态后重试。")
    return current
  }
  signal.addEventListener("abort", dispose, { once: true })
  try {
    const readEntry = async () => {
      const entry = await pluginClient.entry(child.id, pluginId, signal)
      if (
        typeof entry?.releaseId !== "string" ||
        !entry.releaseId ||
        typeof entry.version !== "string" ||
        !entry.version ||
        typeof entry.entry !== "string" ||
        !Array.isArray(entry.styles) ||
        entry.styles.some((href) => typeof href !== "string")
      )
        throw new Error("应用资源格式不正确。")
      return entry
    }
    assertReady()
    let entry = await readEntry()
    if (!matchesRelease(assertReady(), entry)) {
      // Status and entry are separate reads. Reconcile before loading either asset type.
      await pluginStore.refresh()
      if (!matchesRelease(assertReady(), entry)) entry = await readEntry()
    }
    const assertEntry = () => {
      if (!matchesRelease(assertReady(), entry)) throw new Error("应用入口已更新，请重试。")
    }
    assertEntry()
    assertFrontendProtocol(entry.frontendApi)
    const dev = entry.development
    const assertActive = (dispatchState?: ApiError["dispatchState"]) => {
      const current = assertAuthorized(dispatchState)
      if (
        dev &&
        (!current.effectiveEnabled ||
          current.operationState !== "ready" ||
          !matchesRelease(current, entry))
      )
        throw inactive(dispatchState)
    }
    const entryUrl = dev
      ? developmentUrl(entry.entry, pluginId, dev)
      : pluginAssetUrl(entry.entry, pluginId, entry.version)
    const styles = entry.styles.map((value) => pluginAssetUrl(value, pluginId, entry.version))
    const [, { module, developmentStyles }] = await Promise.all([
      Promise.all(styles.map((href) => stylesheet(href, styleController.signal, links))),
      loadPluginModule(entryUrl, dev, assertEntry),
    ])
    assertEntry()
    if (typeof module.mount !== "function") throw new Error("应用入口缺少挂载方法，请联系管理员。")
    if (developmentStyles) {
      compiledStyles = document.createElement("style")
      compiledStyles.textContent = developmentStyles
      document.head.append(compiledStyles)
    }
    document.body.append(overlay)
    const context: PluginContext = {
      child: { id: child.id, name: child.name },
      releaseId: entry.releaseId,
      signal,
      overlay,
      isActive: () => pageActive,
      onVisibility: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      guardChildChange: (guard) => {
        assertActive()
        const unregister = runtime.guardChildChange(guard)
        childGuards.add(unregister)
        return () => {
          unregister()
          childGuards.delete(unregister)
        }
      },
      api: async <T>(
        path: string,
        options?: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown },
      ) => {
        assertActive("not_dispatched")
        let relative: string
        try {
          relative = businessPath(path)
        } catch (error) {
          throw new ApiError((error as Error).message, "validation", 0, "", "not_dispatched")
        }
        const result = await runtime.api<T>(
          `${pluginBase(child.id, pluginId)}/runtime/${relative}`,
          options?.method || "GET",
          options?.body,
          {
            ...frontendHeaders,
            // Identifies the loaded UI for diagnostics and the installed base for development.
            "X-Plugin-Release": entry.releaseId,
            ...(dev
              ? {
                  "X-Plugin-Dev-Session": dev.sessionId,
                  "X-Plugin-Dev-Revision": String(dev.revision),
                }
              : {}),
          },
          signal,
        )
        assertActive()
        return result
      },
      notify: (message) => {
        assertActive()
        notify(message)
      },
      navigateCore: (view) => {
        assertActive()
        if (["calendar", "store", "settings"].includes(view)) runtime.setView(view)
      },
      refreshChild: () => {
        assertActive()
        return runtime.refresh(true)
      },
    }
    if (dev) {
      const compiled = developmentStyles !== undefined
      developmentStatus = document.createElement("p")
      developmentStatus.setAttribute("role", "status")
      developmentStatus.textContent = `开发模式 · ${compiled ? "前端编译预览，刷新获取改动" : "前端源码热更新"} · 后端${dev.backend ? "源码运行" : "已安装版本"}`
      host.append(developmentStatus)
    }
    host.append(root)
    const cleanup = module.mount(root, context)
    if (typeof cleanup !== "function") throw new Error("应用未提供卸载方法，请联系管理员。")
    if (disposed) {
      try {
        cleanup()
      } catch {
        /* Already detached. */
      }
    } else unmount = cleanup
    assertActive()
    if (dev) {
      const check = async () => {
        try {
          const latest = await pluginClient.entry(child.id, pluginId, signal)
          if (disposed || signal.aborted) return
          if (latest.development?.state === "draining") {
            if (developmentStatus)
              developmentStatus.textContent = "开发模式 · 正在等待请求完成并重载…"
            monitor = window.setTimeout(check, 1000)
            return
          }
          if (latest.development?.sessionId !== dev.sessionId) {
            dispose()
            // Session boundary: clear Vite's sockets, styles and cached modules.
            window.location.reload()
            return
          }
          if (
            latest.releaseId !== entry.releaseId ||
            latest.version !== entry.version ||
            latest.development?.revision !== dev.revision
          ) {
            dispose()
            options.onDevelopmentChange?.()
            return
          }
          const health = await fetch(dev.base + "__dev_health", {
            signal,
            credentials: "same-origin",
            cache: "no-store",
          })
          if (!health.ok) throw new Error("插件开发服务不可用，请检查开发终端后重试。")
          monitor = window.setTimeout(check, 2000)
        } catch (error) {
          if (disposed || signal.aborted) return
          dispose()
          options.onDevelopmentError?.((error as Error).message)
        }
      }
      monitor = window.setTimeout(check, 2000)
    }
    return { dispose, setActive }
  } catch (error) {
    dispose()
    throw error
  }
}
