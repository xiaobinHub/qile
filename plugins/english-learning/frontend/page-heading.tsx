import type { ReactNode, Ref } from "react"
import { ArrowLeft } from "lucide-react"

export function PageHeading({
  title,
  count,
  back,
  actions,
  headingRef,
}: {
  title: string
  count?: string
  back?: { label: string; onClick: () => void }
  actions?: ReactNode
  headingRef?: Ref<HTMLHeadingElement>
}) {
  return (
    <header className="elw-heading">
      <div className="elw-title">
        {back && (
          <button
            type="button"
            className="elw-back"
            aria-label={back.label}
            title={back.label}
            onClick={back.onClick}
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
        )}
        <h1 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>
          {title}
        </h1>
        {count && <small className="elw-count">{count}</small>}
      </div>
      {actions && <div className="elw-actions">{actions}</div>}
    </header>
  )
}
