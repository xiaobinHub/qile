import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react"
import { BookOpen, Info, Search, X } from "lucide-react"
import type { PluginContext } from "@plugin-sdk/index"
import { Alert, AlertDescription } from "@shared/components/ui/alert"
import { Button as SharedButton } from "@shared/components/ui/button"
import { Checkbox } from "@shared/components/ui/checkbox"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@shared/components/ui/dialog"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@shared/components/ui/empty"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@shared/components/ui/sheet"
import { Skeleton } from "@shared/components/ui/skeleton"
import { cn } from "@shared/lib/utils"
import { OrderEmptyArt } from "./order-empty-art"

export const SurfaceContext = createContext<{ context: PluginContext; active: boolean } | null>(
  null,
)

export function Button({ type = "button", ...props }: ComponentProps<typeof SharedButton>) {
  return <SharedButton type={type} {...props} />
}

function revealFocusedField(scrollport: HTMLElement) {
  const document = scrollport.ownerDocument
  const field = document.activeElement
  if (
    !document.documentElement.hasAttribute("data-app-keyboard-open") ||
    !field?.matches("input, textarea, select, [contenteditable='true']") ||
    !scrollport.contains(field)
  )
    return
  const bounds = scrollport.getBoundingClientRect()
  const target = field.getBoundingClientRect()
  const top = bounds.top + 8
  const bottom = bounds.bottom - 8
  if (target.top < top || target.height > bottom - top) scrollport.scrollTop += target.top - top
  else if (target.bottom > bottom) scrollport.scrollTop += target.bottom - bottom
}

export function Overlay({
  title,
  children,
  actions,
  onClose,
  returnFocus,
  side,
  wide,
  plain,
  busy,
  scrollKey,
  className,
}: {
  title: string
  children: ReactNode
  actions?: ReactNode
  onClose: () => void
  returnFocus: HTMLElement | null
  side?: "left" | "right"
  wide?: boolean
  plain?: boolean
  busy?: boolean
  scrollKey?: string
  className?: string
}) {
  const surface = useContext(SurfaceContext)
  const active = surface?.active ?? true
  const context = surface?.context
  const portal = context?.overlay
  const Root = side ? Sheet : Dialog
  const Content = side ? SheetContent : DialogContent
  const Header = side ? SheetHeader : DialogHeader
  const Title = side ? SheetTitle : DialogTitle
  const body = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const scrollTop = useRef(0)
  const currentStep = useRef(scrollKey)
  const closed = useRef(false)
  const restore = useCallback(() => {
    if (!closed.current || !context?.isActive() || context.signal.aborted) return
    const anchor = returnFocus?.isConnected
      ? returnFocus
      : returnFocus?.id
        ? document.getElementById(returnFocus.id)
        : null
    const parentHeading = anchor
      ?.closest(".zsd-overlay")
      ?.querySelector<HTMLElement>(".zsd-overlay-title")
    const target =
      anchor?.getClientRects().length && !anchor.matches(":disabled, [aria-disabled='true']")
        ? anchor
        : (parentHeading ??
          document.querySelector<HTMLElement>(
            ".zsd-app > .zsd-nav [role='tab'][aria-selected='true']",
          ))
    target?.focus({ preventScroll: true })
  }, [context, returnFocus])
  useLayoutEffect(() => {
    closed.current = false
    return () => {
      closed.current = true
      // Restore after the portal is detached, including when Radix's focus scope
      // defers its close callback until after the dialog has disappeared.
      queueMicrotask(restore)
    }
  }, [restore])
  const bindBody = useCallback(
    (node: HTMLDivElement | null) => {
      body.current = node
      if (!node || !active) return
      node.scrollTop = scrollTop.current
      const observer = new ResizeObserver(() => revealFocusedField(node))
      observer.observe(node)
      return () => {
        observer.disconnect()
        if (body.current === node) body.current = null
      }
    },
    [active],
  )
  useLayoutEffect(() => {
    if (currentStep.current === scrollKey) return
    currentStep.current = scrollKey
    scrollTop.current = 0
    if (body.current) body.current.scrollTop = 0
    if (active) titleRef.current?.focus({ preventScroll: true })
  }, [scrollKey, active])
  const blockDismiss = (event: { preventDefault(): void }) => {
    if (!active || busy) event.preventDefault()
  }
  if (!portal) return null
  return (
    <Root
      open
      modal={active}
      onOpenChange={(open) => {
        if (!open && active && !busy) onClose()
      }}
    >
      <Content
        side={side}
        className={cn(
          "zsd-overlay",
          side ? "zsd-sheet" : "zsd-dialog",
          wide && "zsd-wide",
          plain && "zsd-overlay-plain",
          className,
        )}
        portalContainer={portal}
        showCloseButton={false}
        aria-describedby={undefined}
        aria-busy={busy}
        onEscapeKeyDown={blockDismiss}
        onInteractOutside={blockDismiss}
        onOpenAutoFocus={(event) => {
          if (titleRef.current) {
            event.preventDefault()
            if (active) titleRef.current.focus({ preventScroll: true })
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restore()
        }}
      >
        <Header className="zsd-overlay-header">
          <Title
            className={cn("zsd-overlay-title", plain && "zsd-sr-only")}
            tabIndex={-1}
            ref={titleRef}
          >
            {title}
          </Title>
          <Button
            aria-label={`关闭${title}`}
            size="icon"
            variant={plain ? "outline" : "ghost"}
            className={plain ? "zsd-detail-close" : undefined}
            disabled={busy}
            onClick={onClose}
          >
            <X />
          </Button>
        </Header>
        <div
          className="zsd-overlay-body"
          ref={bindBody}
          onFocus={(event) => revealFocusedField(event.currentTarget)}
          onScroll={(event) => {
            if (active) scrollTop.current = event.currentTarget.scrollTop
          }}
        >
          {children}
        </div>
        {actions && <div className="zsd-overlay-actions">{actions}</div>}
      </Content>
    </Root>
  )
}

export function Notice({ children, error }: { children: ReactNode; error?: boolean }) {
  return (
    <Alert
      className="zsd-notice"
      variant={error ? "destructive" : "default"}
      role={error ? "alert" : "status"}
    >
      <Info />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}

export function Retry({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Notice error>
      <div className="zsd-spread">
        <span>{message}</span>
        <Button variant="outline" onClick={onRetry}>
          重试
        </Button>
      </div>
    </Notice>
  )
}

export function Loading({ label = "正在加载…" }: { label?: string }) {
  return (
    <div className="zsd-loading" role="status">
      <span>{label}</span>
      <Skeleton className="h-2 w-24" aria-hidden="true" />
    </div>
  )
}

export function EmptyState({
  title,
  description,
  children,
  icon: Icon = BookOpen,
  media,
  className,
}: {
  title: string
  description?: string
  children?: ReactNode
  icon?: typeof Search
  media?: ReactNode
  className?: string
}) {
  return (
    <Empty className={cn("zsd-empty", className)}>
      <EmptyHeader>
        {media ?? (
          <EmptyMedia variant="icon">
            <Icon />
          </EmptyMedia>
        )}
        <EmptyTitle>{title}</EmptyTitle>
        {description && <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
      {children && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  )
}

export function PersonalEmptyState({
  title,
  description,
  children,
  compact = false,
}: {
  title: string
  description?: string
  children?: ReactNode
  compact?: boolean
}) {
  return (
    <EmptyState
      className={cn("zsd-illustrated-empty", compact && "zsd-empty-compact")}
      title={title}
      description={description}
      media={<OrderEmptyArt />}
    >
      {children}
    </EmptyState>
  )
}

export function CheckRow({
  children,
  className,
  ...props
}: Omit<ComponentProps<typeof Checkbox>, "children" | "className"> & {
  children?: ReactNode
  className?: string
}) {
  const id = useId()
  return (
    <label className={cn("zsd-check-row", className)} htmlFor={id}>
      <Checkbox {...props} id={id} />
      {children != null && children !== false && <span>{children}</span>}
    </label>
  )
}

export function NativeSelect({ className, ...props }: ComponentProps<"select">) {
  return <select className={cn("zsd-select", className)} {...props} />
}

export function useScrollPosition(active: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const position = useRef(0)
  useLayoutEffect(() => {
    if (active && ref.current) ref.current.scrollTop = position.current
  }, [active])
  return {
    ref,
    onScroll(event: React.UIEvent<HTMLDivElement>) {
      if (active) position.current = event.currentTarget.scrollTop
    },
    reset() {
      position.current = 0
      if (ref.current) ref.current.scrollTop = 0
    },
  }
}

// Login images use verified image data or same-origin preview assets.
export function imageSource(value?: string) {
  if (!value) return ""
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(value)) return value
  try {
    const url = new URL(value, window.location.origin)
    if (url.origin === window.location.origin && !url.username && !url.password) return url.href
  } catch {
    // Leave the icon visible if the response is not a usable URL.
  }
  return ""
}

export function Cover({ url, className }: { url?: string; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string>()
  const src = url?.startsWith("https://") && url !== failedUrl ? url : undefined
  return (
    <span className={cn("zsd-cover", className)} aria-hidden="true">
      {src ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(src)}
        />
      ) : (
        <BookOpen />
      )}
    </span>
  )
}
