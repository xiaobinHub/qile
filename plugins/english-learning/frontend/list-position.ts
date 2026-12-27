import { useCallback, useLayoutEffect, useRef, type RefObject } from "react"

export type WorkspaceViewport = RefObject<HTMLDivElement | null>

export function useListPosition(
  viewport: WorkspaceViewport,
  inDetail: boolean,
  listViewport = viewport,
) {
  const position = useRef(0)
  const wasInDetail = useRef(false)
  const headingRef = useRef<HTMLHeadingElement>(null)

  const captureListPosition = useCallback(() => {
    position.current = listViewport.current?.scrollTop ?? 0
  }, [listViewport])

  useLayoutEffect(() => {
    if (wasInDetail.current === inDetail) return
    wasInDetail.current = inDetail
    headingRef.current?.focus({ preventScroll: true })
    if (inDetail) viewport.current?.scrollTo(0, 0)
    else listViewport.current?.scrollTo(0, position.current)
  }, [viewport, inDetail, listViewport])

  return { captureListPosition, headingRef }
}
