type CardPosition = { element: HTMLElement; rect: DOMRect }

type RemovalSnapshot = {
  cards: CardPosition[]
  index: number
  bounds: DOMRect
  scrollTop: number
  anchor: { element: HTMLElement; offset: number } | undefined
  visible: boolean
  restoreFocus: boolean
}

function inView(rect: DOMRect, bounds: DOMRect) {
  return rect.bottom > bounds.top && rect.top < bounds.bottom
}

export function captureFavoriteRemoval(
  viewport: HTMLElement,
  grid: HTMLElement,
  teacherId: string,
): RemovalSnapshot | null {
  const bounds = viewport.getBoundingClientRect()
  if (!bounds.height) return null
  const elements = Array.from(grid.children) as HTMLElement[]
  const index = elements.findIndex((element) => element.dataset.teacherId === teacherId)
  if (index < 0) return null

  const cards = elements.map((element) => ({ element, rect: element.getBoundingClientRect() }))
  const target = cards[index]
  const visible = inView(target.rect, bounds)
  const previous = cards
    .slice(0, index)
    .reverse()
    .find((card) => inView(card.rect, bounds))
  const following = visible ? cards[index + 1] : undefined
  const reference =
    previous ?? following ?? cards.find((card) => card !== target && inView(card.rect, bounds))
  const active = viewport.ownerDocument.activeElement
  return {
    cards,
    index,
    bounds,
    scrollTop: viewport.scrollTop,
    anchor: reference && {
      element: reference.element,
      offset: (reference === following ? target.rect.top : reference.rect.top) - bounds.top,
    },
    visible,
    restoreFocus: !!active?.matches(".mison-star:focus-visible") && target.element.contains(active),
  }
}

export function releaseTeacherListTail(viewport: HTMLElement, tail: HTMLElement) {
  if (
    tail.style.height &&
    viewport.scrollTop <= Math.max(0, tail.offsetTop - viewport.clientHeight)
  ) {
    tail.style.height = ""
  }
}

export function playFavoriteRemoval(
  snapshot: RemovalSnapshot,
  viewport: HTMLElement,
  tail: HTMLElement,
  layer: HTMLElement,
  expanded: boolean,
) {
  const { anchor, cards, index } = snapshot
  const bounds = viewport.getBoundingClientRect()
  const naturalEnd = tail.offsetTop - viewport.clientHeight
  const scrollTop = anchor?.element.isConnected
    ? Math.max(
        0,
        viewport.scrollTop +
          anchor.element.getBoundingClientRect().top -
          bounds.top -
          anchor.offset,
      )
    : Math.min(snapshot.scrollTop, Math.max(0, naturalEnd))
  // Keep the anchored row reachable even when the browser clamps a shorter scroll range.
  const extra = scrollTop > 0 ? Math.max(0, Math.ceil(scrollTop - naturalEnd)) : 0
  tail.style.height = extra ? `${extra}px` : ""
  viewport.scrollTop = scrollTop

  if (
    snapshot.restoreFocus &&
    viewport.ownerDocument.activeElement === viewport.ownerDocument.body
  ) {
    const next = cards[index + 1]?.element.querySelector<HTMLButtonElement>(
      ".mison-star:not(:disabled)",
    )
    const previous = cards[index - 1]?.element.querySelector<HTMLButtonElement>(
      ".mison-star:not(:disabled)",
    )
    const focus = next?.isConnected ? next : previous?.isConnected ? previous : viewport
    focus.focus({ preventScroll: true })
  }
  if (
    !snapshot.visible ||
    !bounds.height ||
    Math.abs(bounds.width - snapshot.bounds.width) > 1 ||
    typeof layer.animate !== "function" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return null

  const origin = layer.getBoundingClientRect()
  const animations: Animation[] = []
  const copies: HTMLElement[] = []
  function fadeCopy({ element, rect }: CardPosition, duration: number, scale = 1) {
    const copy = element.cloneNode(true) as HTMLElement
    copy.removeAttribute("data-teacher-id")
    Object.assign(copy.style, {
      top: `${rect.top - origin.top}px`,
      left: `${rect.left - origin.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
    layer.append(copy)
    copies.push(copy)
    animations.push(
      copy.animate(
        [
          { opacity: 1, transform: "scale(1)" },
          { opacity: 0, transform: `scale(${scale})` },
        ],
        { duration, easing: "ease-in", fill: "both" },
      ),
    )
  }

  const following = cards
    .slice(index + 1)
    .filter(({ element }) => element.isConnected)
    .map((card) => ({ card, after: card.element.getBoundingClientRect() }))
  fadeCopy(cards[index], 120, 0.98)
  for (const { card, after } of following) {
    const wasVisible = inView(card.rect, snapshot.bounds)
    if (!wasVisible && !inView(after, bounds)) continue
    const x = card.rect.left - after.left
    const y = card.rect.top - after.top
    if (Math.abs(x) < 1 && Math.abs(y) < 1) continue
    // A card wrapping to the end of the previous row moves into the destination locally.
    const wraps = !expanded && x < -1
    if (wraps && wasVisible) fadeCopy(card, 60)
    animations.push(
      card.element.animate(
        wraps
          ? [
              { transform: "translateY(10px)", opacity: 0 },
              { transform: "translateY(0)", opacity: 1 },
            ]
          : [{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0, 0)" }],
        { duration: 180, delay: 60, easing: "ease-out", fill: "both" },
      ),
    )
  }

  return {
    scrollTop: viewport.scrollTop,
    finished: Promise.allSettled(animations.map((animation) => animation.finished)),
    clear() {
      animations.forEach((animation) => animation.cancel())
      copies.forEach((copy) => copy.remove())
    },
  }
}
