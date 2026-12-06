import { createElement } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import type { PluginContext } from "@plugin-sdk/index"
import { App } from "./app"

export function mount(container: HTMLElement, context: PluginContext) {
  const root = createRoot(container)
  flushSync(() => root.render(createElement(App, { context })))
  return () => root.unmount()
}
