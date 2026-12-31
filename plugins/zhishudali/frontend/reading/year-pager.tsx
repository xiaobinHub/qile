import { useRef, type ReactNode, type TouchEvent } from "react"

const gap = 24
const position = (index: number) => `translate3d(calc(${-index * 100}% - ${index * gap}px), 0, 0)`

type Drag = {
  id: number
  x: number
  y: number
  time: number
  stride: number
  origin: number
  offset: number
}

export function YearPager({
  years,
  year,
  select,
  children,
}: {
  years: string[]
  year: string
  select: (year: string) => void
  children: (year: string) => ReactNode
}) {
  const index = years.indexOf(year)
  const track = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)

  function move(event: TouchEvent<HTMLDivElement>) {
    const d = drag.current
    const touch = event.touches[0]
    if (!d || !touch || touch.identifier !== d.id) return
    const dx = touch.clientX - d.x
    const strip = track.current!
    if (!d.stride) {
      const dy = touch.clientY - d.y
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return
      if (Math.abs(dx) < 1.4 * Math.abs(dy)) {
        drag.current = null
        return
      }
      // A second drag can pick up an unfinished glide at its visible position.
      const rect = strip.getBoundingClientRect()
      d.stride = rect.width + gap
      d.origin = rect.left - event.currentTarget.getBoundingClientRect().left + index * d.stride
      strip.getAnimations().forEach((animation) => animation.cancel())
    }
    const delta = d.origin + dx
    const atEdge = delta > 0 ? index === 0 : index === years.length - 1
    d.offset = atEdge
      ? delta / (4 + Math.abs(delta) / 56)
      : Math.max(-d.stride, Math.min(d.stride, delta))
    strip.style.transform = `translate3d(${d.offset - index * d.stride}px, 0, 0)`
  }

  function finish(event?: TouchEvent<HTMLDivElement>) {
    const d = drag.current
    drag.current = null
    if (!d?.stride) return
    const strip = track.current!
    const end = event?.changedTouches[0]
    let next = index
    if (event && !event.touches.length && end?.identifier === d.id) {
      if (event.cancelable) event.preventDefault()
      const dx = end.clientX - d.x
      const flick = Math.abs(dx) >= 44 && Math.abs(dx) > 0.45 * (event.timeStamp - d.time)
      // A re-grab still on the outgoing page must not skip across the destination.
      if (dx * d.offset > 0 && (flick || Math.abs(d.offset) >= Math.min(108, d.stride * 0.18))) {
        const target = index - Math.sign(d.offset)
        if (years[target]) next = target
      }
    }
    const from = strip.style.transform
    strip.style.transform = position(next)
    const remaining = Math.abs(d.offset + (next - index) * d.stride)
    if (remaining > 0.5 && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const duration = next === index ? 220 : 180 + (190 * remaining) / d.stride
      strip.animate([{ transform: from }, { transform: strip.style.transform }], {
        duration,
        easing: "cubic-bezier(0.24, 0.64, 0.28, 1)",
      })
    }
    if (next !== index) select(years[next])
  }

  return (
    <div
      className="zrd-year-viewport"
      onTouchStart={(event) => {
        if (event.touches.length !== 1) return finish()
        const { identifier: id, clientX: x, clientY: y } = event.touches[0]
        drag.current = { id, x, y, time: event.timeStamp, stride: 0, origin: 0, offset: 0 }
      }}
      onTouchMove={move}
      onTouchEnd={finish}
      onTouchCancel={() => finish()}
    >
      <div
        className="zrd-year-track"
        ref={track}
        style={{ columnGap: gap, transform: position(index) }}
      >
        {years.map((y, i) =>
          Math.abs(i - index) <= 1 ? (
            <div key={y} className="zrd-year-page" style={{ gridColumn: i + 1 }} inert={y !== year}>
              {children(y)}
            </div>
          ) : null,
        )}
      </div>
    </div>
  )
}
