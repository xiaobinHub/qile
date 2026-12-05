import { useEffect, useRef, useState, type ChangeEvent } from "react"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@shared/components/ui/alert-dialog"
import { Button } from "@shared/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@shared/components/ui/dialog"
import type { EntryChange } from "./entry-menu"
import { invoke, message, operationId, type Context } from "./shared"

export function EntryDialog({
  context,
  kind,
  change,
  close,
  saved,
}: {
  context: Context
  kind: "word" | "sentence"
  change?: EntryChange
  close: () => void
  saved: (created: number) => Promise<void>
}) {
  const entry = change?.entry
  const action = change?.action ?? "import"
  const [draft, setDraft] = useState(entry?.source ?? "")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState(context.isActive())
  const request = useRef("")
  useEffect(() => context.onVisibility(setActive), [context])

  const isWord = kind === "word"
  const label = isWord ? "单词" : "句子"
  const source = isWord ? draft.trim() : draft
  const changed = !!source.trim() && source !== entry?.source

  async function save() {
    if (busy || (action !== "delete" && !changed)) return
    setBusy(true)
    setError("")
    try {
      request.current ||= operationId()
      const result = await invoke<{ created?: number }>(
        context,
        `${isWord ? "wordbook" : "sentence"}-${action}`,
        {
          ...(entry && { id: entry.id, version: entry.version }),
          ...(action !== "delete" && { source }),
          operationId: request.current,
        },
      )
      if (context.signal.aborted) return
      const created = result.created ?? 0
      await saved(created)
      if (context.signal.aborted) return
      const notice =
        action === "import"
          ? created
            ? "已录入句子。"
            : "这个句子已收录。"
          : `已${action === "edit" ? "修改" : "删除"}${label}。`
      context.notify(notice)
      close()
    } catch (problem) {
      if (!context.signal.aborted) setError(message(problem))
    } finally {
      if (!context.signal.aborted) setBusy(false)
    }
  }

  function dismiss(open: boolean) {
    if (!open && !busy && context.isActive()) close()
  }

  function restoreFocus(event: Event) {
    if (!context.isActive()) event.preventDefault()
    else if (change?.anchor?.isConnected) {
      event.preventDefault()
      change.anchor.focus()
    }
  }

  if (!active) return null

  const problem = error && (
    <p className="eng-error" role="alert">
      {error}
    </p>
  )

  if (action === "delete") {
    return (
      <AlertDialog open onOpenChange={dismiss}>
        <AlertDialogContent portalContainer={context.overlay} onCloseAutoFocus={restoreFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>删除{label}？</AlertDialogTitle>
            <AlertDialogDescription>删除后无法恢复。</AlertDialogDescription>
          </AlertDialogHeader>
          <p className="eng-entry-delete-preview" lang="en">
            {entry?.source}
          </p>
          {problem}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={() => void save()} disabled={busy}>
              {busy ? "正在删除…" : "确认删除"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  }

  const inputProps = {
    autoFocus: true,
    required: true,
    value: draft,
    disabled: busy,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setDraft(event.target.value)
      request.current = ""
      setError("")
    },
  }
  const hasTranslation = entry && "turns" in entry && entry.turns.some((turn) => turn.zh)
  const description = isWord
    ? "请输入一个英文单词或词组。"
    : hasTranslation
      ? "修改原文后会清除已有译文。"
      : undefined
  return (
    <Dialog open onOpenChange={dismiss}>
      <DialogContent
        portalContainer={context.overlay}
        showCloseButton={!busy}
        onCloseAutoFocus={restoreFocus}
        {...(!description && { "aria-describedby": undefined })}
      >
        <DialogHeader>
          <DialogTitle>{action === "edit" ? `修改${label}` : "录入句子"}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form
          className="eng-entry-form"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <label className="eng-field">
            {isWord ? "英文单词" : "文本内容"}
            {isWord ? (
              <input {...inputProps} type="text" maxLength={100} />
            ) : (
              <textarea {...inputProps} rows={7} maxLength={4000} />
            )}
          </label>
          {problem}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={busy}>
              取消
            </Button>
            <Button type="submit" disabled={!changed || busy}>
              {busy ? "正在保存…" : `保存${label}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
