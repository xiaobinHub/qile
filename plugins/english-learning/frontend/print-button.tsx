import { useRef, useState } from "react"
import { Printer } from "lucide-react"
import type { Context } from "./shared"

export function PrintButton({
  context,
  documentText,
  label,
  frameTitle,
  onPrintRequested,
  errorMessage = "打印窗口未打开，请重试。",
}: {
  context: Context
  documentText?: string
  label: string
  frameTitle: string
  onPrintRequested?: () => void
  errorMessage?: string
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [loaded, setLoaded] = useState(false)

  function print() {
    try {
      const target = frame.current?.contentWindow
      if (!target) throw new Error("Missing print frame")
      target.print()
    } catch {
      context.notify(errorMessage)
      return
    }
    onPrintRequested?.()
  }

  return (
    <>
      <button type="button" className="elw-primary" disabled={!loaded} onClick={print}>
        <Printer size={16} aria-hidden="true" /> {label}
      </button>
      {documentText && (
        <iframe
          className="elw-print-frame"
          ref={frame}
          title={frameTitle}
          aria-hidden="true"
          tabIndex={-1}
          sandbox="allow-same-origin allow-modals"
          srcDoc={documentText}
          onLoad={(event) =>
            setLoaded(Boolean(event.currentTarget.contentDocument?.body?.firstElementChild))
          }
        />
      )}
    </>
  )
}
