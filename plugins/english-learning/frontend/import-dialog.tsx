import { useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@shared/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@shared/components/ui/dialog"
import { invoke, message, operationId, wordKey, type Context, type Word } from "./shared"

// The wordbook API accepts up to 100 entries per request.
const importBatchSize = 100

const compactSpaces = (value: string) => value.trim().replace(/\s+/g, " ")

function planImport(draft: string, words: Word[]) {
  const known = new Set(words.map((word) => wordKey(word.source)))
  const entries = new Map<string, string>()
  let repeatedLines = 0
  let fresh = 0
  for (const line of draft.split(/\r\n?|\n|\u2028|\u2029/)) {
    const source = compactSpaces(line)
    if (!source) continue
    const key = source.toLowerCase()
    if (entries.has(key)) {
      repeatedLines += 1
      continue
    }
    entries.set(key, source)
    if (!known.has(key)) fresh += 1
  }
  return { entries: [...entries.values()], repeatedLines, fresh }
}

type ImportRun = {
  entries: string[]
  offset: number
  created: number
  existing: number
  operationId: string
  previousBatchId?: string
}

export function ImportDialog({
  context,
  words,
  close,
  saved,
  refreshWords,
}: {
  context: Context
  words: Word[]
  close: () => void
  saved: (created: number, existing: number) => void
  refreshWords: () => Promise<void>
}) {
  const [draft, setDraft] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState(context.isActive())
  useEffect(() => context.onVisibility(setActive), [context])
  const plan = useMemo(() => planImport(draft, words), [draft, words])
  const request = useRef<ImportRun | undefined>(undefined)
  const saving = useRef(false)
  const [progress, setProgress] = useState<{ processed: number; total: number }>()

  async function submit() {
    if (saving.current || (!request.current && !plan.fresh)) return
    const run = (request.current ??= {
      entries: plan.entries,
      offset: 0,
      created: 0,
      existing: plan.repeatedLines,
      operationId: "",
    })
    saving.current = true
    setBusy(true)
    setError("")
    const total = run.entries.length
    try {
      while (run.offset < total && !context.signal.aborted) {
        const entries = run.entries.slice(run.offset, run.offset + importBatchSize)
        // Reuse the ID when retrying a batch whose save response was interrupted.
        run.operationId ||= operationId()
        const result = await invoke<{
          created: number
          existing: number
          continuationBatchId?: string
        }>(context, "wordbook-import", {
          entries,
          operationId: run.operationId,
          ...(run.previousBatchId && { previousBatchId: run.previousBatchId }),
        })
        run.created += result.created
        run.existing += result.existing
        run.offset += entries.length
        run.operationId = ""
        run.previousBatchId = result.continuationBatchId
        if (!context.signal.aborted && total > importBatchSize) {
          setProgress({ processed: run.offset, total })
        }
      }
      if (!context.signal.aborted) {
        request.current = undefined
        saved(run.created, run.existing)
      }
    } catch (problem) {
      if (!context.signal.aborted) {
        setError(message(problem))
        void refreshWords()
      }
    } finally {
      saving.current = false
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
        className="eng-import-dialog"
        portalContainer={context.overlay}
        showCloseButton={!busy}
        onPointerDownOutside={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          if (!context.isActive()) event.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>批量录入单词</DialogTitle>
        </DialogHeader>
        <div className="eng-import-body">
          <DialogDescription>每行录入一个英文单词或词组，例如 play basketball</DialogDescription>
          <label className="eng-field">
            英文单词
            <textarea
              autoFocus
              rows={7}
              value={draft}
              disabled={busy}
              placeholder={"apple\nred pencil\nplay basketball"}
              onChange={(event) => {
                setDraft(event.target.value)
                request.current = undefined
                setProgress(undefined)
                setError("")
              }}
            />
          </label>
          {error && (
            <p className="eng-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <DialogFooter className="eng-import-footer">
          {(progress || plan.entries.length > 0) && (
            <p className="eng-muted" role="status">
              {progress
                ? `已处理 ${progress.processed} / ${progress.total} 条`
                : `新增 ${plan.fresh} · 重复 ${plan.entries.length + plan.repeatedLines - plan.fresh}`}
            </p>
          )}
          <Button onClick={() => void submit()} disabled={busy || (!plan.fresh && !error)}>
            {busy ? "正在保存…" : "保存单词"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
