import { useEffect, useRef, useState, type RefObject } from "react"

const minimumRows = 64
const scrollStep = 8
const rowBuffer = 12
const initialWindow = { start: 0, end: 40 }

export function useWordListWindow(
  viewport: RefObject<HTMLDivElement | null>,
  count: number,
  active: boolean,
  lastScroll: RefObject<number>,
) {
  const measureRow = useRef<HTMLSpanElement>(null)
  const [range, setRange] = useState(initialWindow)
  const current = useRef(initialWindow)
  const windowed = count > minimumRows

  useEffect(() => {
    if (!active || !viewport.current) return
    const list = viewport.current
    const ruler = measureRow.current
    let frame = 0
    let rowHeight = 0
    let listHeight = 0

    function schedule() {
      if (!frame && rowHeight && listHeight) frame = requestAnimationFrame(update)
    }

    function resize() {
      rowHeight = ruler?.getBoundingClientRect().height ?? 0
      listHeight = list.clientHeight
      schedule()
    }

    function update() {
      frame = 0
      if (!rowHeight || !listHeight) return
      const top = Math.max(0, list.scrollTop)
      const first = Math.floor(top / rowHeight / scrollStep) * scrollStep
      const last = Math.ceil((top + listHeight) / rowHeight / scrollStep) * scrollStep
      const start = Math.min(Math.max(0, first - rowBuffer), count - initialWindow.end)
      const end = Math.min(count, last + rowBuffer)
      if (start === current.current.start && end === current.current.end) return
      current.current = { start, end }
      setRange(current.current)
    }

    function scroll() {
      lastScroll.current = performance.now()
      schedule()
    }

    const observer = ruler && new ResizeObserver(resize)
    if (observer && ruler) {
      observer.observe(list)
      observer.observe(ruler)
      resize()
    }
    list.addEventListener("scroll", scroll, { passive: true })
    return () => {
      list.removeEventListener("scroll", scroll)
      observer?.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [active, count, lastScroll, viewport])

  function reset() {
    viewport.current?.scrollTo(0, 0)
    current.current = initialWindow
    setRange(initialWindow)
  }

  return {
    windowed,
    measureRow,
    reset,
    start: windowed ? Math.min(range.start, count - initialWindow.end) : 0,
    end: windowed ? Math.min(range.end, count) : count,
  }
}
