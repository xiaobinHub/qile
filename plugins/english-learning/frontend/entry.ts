import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { App } from "./app"
import type { Context } from "./shared"
import "./utilities.css"
import "./style.css"

export function mount(container: HTMLElement, context: Context) {
  container.classList.add("english-learning-ui")
  context.overlay.classList.add("english-learning-ui")
  const root = createRoot(container)
  flushSync(() => root.render(createElement(App, { context })))
  return () => {
    root.unmount()
    context.overlay.classList.remove("english-learning-ui")
    container.classList.remove("english-learning-ui")
  }
}
