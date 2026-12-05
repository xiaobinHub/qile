import { useEffect, useRef, useState } from "react"
import { Button } from "@shared/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@shared/components/ui/dialog"
import { invoke, message, operationId, type Context, type Word } from "./shared"

const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase()

export function ImportDialog({
  context,
  words,
  close,
  saved,
}: {
  context: Context
  words: Word[]
  close: () => void
  saved: (created: number, existing: number) => void
}) {
  const [draft, setDraft] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState(context.isActive())
  useEffect(() => context.onVisibility(setActive), [context])
  const request = useRef("")
  const entries = draft
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean)
  const existing = new Set(words.map((word) => normalize(word.source)))
  const unique = new Set(entries.map(normalize))
  const fresh = [...unique].filter((key) => !existing.has(key)).length
  const overLimit = entries.length > 100

  async function submit() {
    if (busy || !fresh || overLimit) return
    setBusy(true)
    setError("")
    try {
      request.current ||= operationId()
      const result = await invoke<{ created: number; existing: number }>(
        context,
        "wordbook-import",
        {
          entries,
          operationId: request.current,
        },
      )
      if (!context.signal.aborted) saved(result.created, result.existing)
    } catch (problem) {
      if (!context.signal.aborted) setError(message(problem))
    } finally {
      if (!context.signal.aborted) setBusy(false)
    }
  }

  if (!active) return null
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy && context.isActive()) close()
      }}
    >
      <DialogContent
        portalContainer={context.overlay}
        showCloseButton={!busy}
        onCloseAutoFocus={(event) => {
          if (!context.isActive()) event.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>批量录入单词</DialogTitle>
          <DialogDescription>
            每行一个英文单词或词组，每批最多 100 行。重复的内容会自动跳过。
          </DialogDescription>
        </DialogHeader>
        <label className="eng-field">
          英文单词
          <textarea
            autoFocus
            rows={7}
            value={draft}
            disabled={busy}
            placeholder={"apple\nbat\nred pencil"}
            onChange={(event) => {
              setDraft(event.target.value)
              request.current = ""
              setError("")
            }}
          />
        </label>
        {entries.length > 0 && (
          <p className="eng-muted" aria-live="polite">
            新增 {fresh} · 重复 {entries.length - fresh}
          </p>
        )}
        {(overLimit || error) && (
          <p className="eng-error" role="alert">
            {overLimit ? "每批最多录入 100 行。" : error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>
            取消
          </Button>
          <Button onClick={() => void submit()} disabled={!fresh || busy || overLimit}>
            {busy ? "正在保存…" : "保存单词"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
