import { useCallback, useContext, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { BookOpen, CalendarDays } from "lucide-react"
import { ToastProvider, useToast } from "@shared/components/ui/toast"
import { errorText } from "../api"
import { Button, Notice, Overlay, SurfaceContext } from "../ui"
import {
  type Book,
  type CatalogBook,
  type Draft,
  dateLabel,
  draft,
  emptyBook,
  exact,
  applyCatalogBook,
  isbn13,
  newBookId,
  payload,
  problem,
  resolveBook,
  bookTitle,
  today,
  totals,
} from "./model"
import { Editor } from "./editor"
import { OrderPicker } from "./pickers"
import {
  BookLabel,
  Cover,
  EntryChoices,
  Summary,
  useReading,
  type Entry,
  type Shortcut,
} from "./shared"

export type DialogStart = {
  anchor: HTMLElement
  entry?: Entry
  shortcut?: Shortcut
  book?: Book
  edit?: boolean
}
const titles = {
  choose: "记一本",
  order: "从我的订单选",
  confirm: "确认阅读记录",
  detail: "阅读详情",
  remove: "删除阅读记录",
  done: "已保存阅读记录",
}
type Step = keyof typeof titles

function Details({ book }: { book: Book }) {
  return (
    <div className="zrd-detail">
      <Cover book={book} />
      <BookLabel book={book} />
      <dl>
        <div>
          <dt>
            <CalendarDays aria-hidden="true" />
            读完日期
          </dt>
          <dd>
            <time dateTime={book.date}>{dateLabel(book.date)}</time>
          </dd>
        </div>
        <div>
          <dt>
            <BookOpen aria-hidden="true" />
            全书字数
          </dt>
          <dd>
            {book.words ? (
              exact(book.words)
            ) : book.pendingWords ? (
              <>
                {exact(book.pendingWords)}
                <small className="zrd-pending">待核对，未计入</small>
              </>
            ) : (
              "字数待补"
            )}
          </dd>
        </div>
      </dl>
    </div>
  )
}

type ReadingDialogProps = {
  start: DialogStart
  close: () => void
  showSaved: (item: Book) => void
}

export function ReadingDialog(props: ReadingDialogProps) {
  const { context } = useContext(SurfaceContext)!
  // Keep notifications in the same Radix layer as the modal so their close button works.
  return createPortal(
    <ToastProvider>
      <ReadingForm {...props} />
    </ToastProvider>,
    context.overlay,
  )
}

function ReadingForm({ start, close, showSaved }: ReadingDialogProps) {
  const { context } = useContext(SurfaceContext)!
  const { toast } = useToast()
  const { api, books, refresh, library, bindingRevision } = useReading()
  const { entry, shortcut, book, anchor } = start
  const [step, setStep] = useState<Step>(() =>
    book ? (start.edit ? "confirm" : "detail") : entry === "manual" ? "confirm" : entry || "choose",
  )
  const [input, setInput] = useState<Draft | undefined>(() =>
    book ? draft(book) : entry === "manual" ? draft(emptyBook("manual")) : undefined,
  )
  // While typing the ISBN, keep the original fields available if the number
  // resolves back to the same book. Only edits to the displayed book persist.
  const current = input && resolveBook(input)
  const [picker, setPicker] = useState<Entry | undefined>(entry)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saved, setSaved] = useState<Book>()
  const [orderApi, setOrderApi] = useState(shortcut?.api || library)
  const pending = useRef(false)
  const mounted = useRef(true)
  const hasChanges = dirty && step !== "done"
  const working = !!current?.busy
  const changed = step !== "done" && picker === "order" && (!orderApi || library !== orderApi)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (!hasChanges && !saving) return
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener("beforeunload", guard)
    const unregister = context.guardChildChange?.(() => {
      if (pending.current) {
        context.notify("阅读记录正在保存，请稍后再切换孩子。")
        return false
      }
      return window.confirm(`${context.child.name} 的阅读记录尚未保存，确定放弃并切换孩子吗？`)
    })
    return () => {
      window.removeEventListener("beforeunload", guard)
      unregister?.()
    }
  }, [context, hasChanges, saving])
  const notify = useCallback(
    (message: string) => {
      if (message && mounted.current && api.isCurrent() && context.isActive())
        toast({ title: message, variant: "destructive" })
    },
    [api, context, toast],
  )
  function choose(mode: Entry) {
    setPicker(mode)
    if (mode === "order") {
      setOrderApi(library)
      setStep("order")
    } else {
      setInput(draft(emptyBook("manual")))
      setStep("confirm")
    }
  }
  function selectBook(row: string, item: Book) {
    setInput({ ...draft({ ...item, id: newBookId(), date: today() }), orderRow: row })
    setDirty(true)
  }
  function patch(changes: Partial<Draft>) {
    setDirty(true)
    setInput((value) =>
      value && value.id === current?.id ? { ...resolveBook(value), ...changes } : value,
    )
  }
  function changeIsbn(isbn: string) {
    setDirty(true)
    setInput((value) => value && { ...value, isbn, distinct: false, candidates: undefined })
  }
  async function lookup(trigger: "auto" | "button" | { scan: string }) {
    if (!current || working) return
    const scannedIsbn = typeof trigger === "object" ? trigger.scan : undefined
    // Explicit lookups bypass the cache. Only an order refresh replaces populated fields.
    const refresh = trigger === "button"
    const refreshOrder = refresh && (picker === "order" || current.source === "order")
    const isbn = isbn13(scannedIsbn ?? current.isbn)
    if (!isbn) return notify("请核对 ISBN 的长度和校验位。")
    const d = scannedIsbn ? resolveBook(current, isbn) : current
    setDirty(true)
    setInput({ ...d, busy: "lookup", candidates: undefined })
    try {
      const { items } = await api.post<{ items: CatalogBook[] }>(
        "reading/lookup",
        refresh ? { isbn, refresh: true } : { isbn },
      )
      if (!mounted.current) return
      if (items.length === 1) patch(applyCatalogBook(d, items[0], refreshOrder))
      else if (items.length)
        patch({ busy: undefined, candidates: { items, refresh: refreshOrder } })
      else {
        patch({ busy: undefined })
        notify("小花生未找到匹配的书目。")
      }
    } catch (e) {
      patch({ busy: undefined })
      notify(errorText(e))
    }
  }
  function confirm() {
    if (!current?.orderRow || !orderApi?.isCurrent() || working) return
    setStep("confirm")
    if (current.isbn && !current.matched && !current.candidates) void lookup("auto")
  }
  async function submit() {
    if (pending.current || working || changed || !current) return
    const message = problem(current, books)
    if (message) return notify(message)
    pending.current = true
    setSaving(true)
    try {
      if (picker === "order") orderApi?.requireCurrent()
      const { item } = await api.post<{ item: Book }>("reading/save", {
        ...payload(current),
        bindingRevision,
      })
      if (!mounted.current || !api.isCurrent()) return
      refresh()
      setDirty(false)
      if (shortcut) {
        setSaved(item)
        setStep("done")
      } else if (book) close()
      else showSaved(item)
    } catch (e) {
      notify(errorText(e))
    } finally {
      pending.current = false
      setSaving(false)
    }
  }
  async function erase() {
    if (!book || pending.current) return
    pending.current = true
    setSaving(true)
    try {
      await api.post("reading/delete", { id: book.id, revision: book.revision })
      refresh()
      close()
    } catch (e) {
      notify(errorText(e))
    } finally {
      pending.current = false
      setSaving(false)
    }
  }
  const title = book && step === "confirm" ? "修改阅读记录" : titles[step]
  const actions = changed ? (
    <Button onClick={close}>关闭</Button>
  ) : (
    <>
      {step === "detail" && (
        <>
          <Button className="zsd-action-summary" variant="ghost" onClick={() => setStep("remove")}>
            删除记录
          </Button>
          <Button onClick={() => setStep("confirm")}>修改记录</Button>
        </>
      )}
      {step === "remove" && (
        <>
          <Button disabled={saving} variant="outline" onClick={() => setStep("detail")}>
            取消
          </Button>
          <Button disabled={saving} variant="destructive" onClick={erase}>
            确认删除
          </Button>
        </>
      )}
      {step === "done" && saved && (
        <>
          <Button variant="outline" onClick={close}>
            返回订单
          </Button>
          <Button onClick={() => showSaved(saved)}>查看阅读记录</Button>
        </>
      )}
      {step === "order" && (
        <Button disabled={!current?.orderRow || working} onClick={confirm}>
          下一步
        </Button>
      )}
      {step === "confirm" && current && (
        <>
          {picker === "order" && (
            <Button variant="outline" disabled={saving || working} onClick={() => setStep("order")}>
              重新选书
            </Button>
          )}
          <Button disabled={saving || working} onClick={submit}>
            {saving ? "正在保存…" : book ? "保存修改" : "保存"}
          </Button>
        </>
      )}
    </>
  )
  return (
    <Overlay
      title={title}
      returnFocus={anchor}
      busy={saving}
      onClose={close}
      className="zrd-dialog"
      actions={step === "choose" ? undefined : actions}
      scrollKey={title}
    >
      {changed ? (
        <Notice>读者证连接已改变，请重新打开订单选书。已保存的阅读记录不受影响。</Notice>
      ) : (
        <>
          {step === "choose" && <EntryChoices onChoose={choose} onClose={close} />}
          {step === "detail" && book && <Details book={book} />}
          {step === "remove" && book && (
            <p>
              确认删除 {dateLabel(book.date)} 读完的《{bookTitle(book)}》 ？阅读报告会同步更新。
            </p>
          )}
          {step === "done" && saved && <Summary prefix="已保存" value={totals([saved])} />}
          {picker === "order" && library && step !== "done" && (
            <OrderPicker
              initial={shortcut?.order}
              selected={current?.orderRow}
              visible={step === "order"}
              onSelect={selectBook}
              notify={notify}
            />
          )}
          {step === "confirm" && current && (
            <Editor
              value={saving ? { ...current, busy: "save" } : current}
              others={books}
              update={patch}
              onIsbnChange={changeIsbn}
              notify={notify}
              lookup={(scan) => lookup(scan ? { scan } : "button")}
            />
          )}
        </>
      )}
    </Overlay>
  )
}
