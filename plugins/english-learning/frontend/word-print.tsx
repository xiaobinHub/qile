import {
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react"
import { Check, Download, Minus, Plus } from "lucide-react"
import { PrintButton } from "./print-button"
import type { Context } from "./shared"
import { layoutSheet, printDocument, sheetPdf, sheetSvg, type SheetPage } from "./word-sheet"
import type { SheetFont, SheetOptions } from "./word-sheet-options"
import "./word-print.css"

const inkColors = [
  ["深灰", "#34404a"],
  ["蓝色", "#2867a6"],
  ["粉色", "#a44463"],
  ["绿色", "#2c7250"],
] as const
const gridColors = [
  ["浅灰", "#a0a6ad"],
  ["浅蓝", "#86acd0"],
  ["浅粉", "#cf9bb2"],
  ["浅绿", "#9abf99"],
] as const
const blankRows = [0, 1, 2, 3, 4]
const minZoom = 60
const maxZoom = 160
const zoomStep = 20

function readDraft(text: string) {
  const words: string[] = []
  let invalidLine: number | undefined
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    const source = line.trim()
    if (!source) continue
    if (source.length > 100 || !/[a-z]/i.test(source) || !/^[a-z0-9 .’'‐‑-]+$/i.test(source))
      invalidLine ??= index + 1
    words.push(source.replace(/ +/g, " "))
  }
  return { words, invalidLine }
}

function useObjectUrl(blob: Blob | null) {
  const [link, setLink] = useState<{ blob: Blob; url: string } | null>(null)
  useEffect(() => {
    if (!blob) return
    const url = URL.createObjectURL(blob)
    setLink({ blob, url })
    return () => URL.revokeObjectURL(url)
  }, [blob])
  return link?.blob === blob ? link.url : undefined
}

function Swatches({
  label,
  colors,
  value,
  onChange,
}: {
  label: string
  colors: ReadonlyArray<readonly [name: string, color: string]>
  value: string
  onChange: (color: string) => void
}) {
  return (
    <fieldset className="elw-print-swatch-field">
      <legend>{label}</legend>
      <div className="elw-print-swatches">
        {colors.map(([name, color]) => (
          <button
            key={color}
            type="button"
            aria-label={label + " " + name}
            aria-pressed={value === color}
            title={name}
            onClick={() => onChange(color)}
          >
            <span style={{ backgroundColor: color }} aria-hidden="true">
              {value === color && <Check size={14} />}
            </span>
          </button>
        ))}
      </div>
    </fieldset>
  )
}

function PrintActions({
  documentText,
  download,
  context,
  onPrintRequested,
}: {
  documentText?: string
  download: Blob | null
  context: Context
  onPrintRequested?: () => void
}) {
  const pdfUrl = useObjectUrl(download)

  return (
    <div className="elw-print-actions">
      <PrintButton
        context={context}
        documentText={documentText}
        label="打印字帖"
        frameTitle="字帖打印文档"
        errorMessage="打印窗口未打开，请下载 PDF 后打印。"
        onPrintRequested={onPrintRequested}
      />
      {pdfUrl ? (
        <a className="elw-button" href={pdfUrl} download="单词字帖.pdf">
          <Download size={16} aria-hidden="true" /> 下载 PDF
        </a>
      ) : (
        <button type="button" className="elw-button" disabled>
          <Download size={16} aria-hidden="true" /> 下载 PDF
        </button>
      )}
      {documentText && !download && <p className="elw-muted">可在打印窗口中将这份字帖存为 PDF。</p>}
    </div>
  )
}

function SheetImage({ sheet, number }: { sheet: SheetPage; number: number }) {
  const image = useMemo(() => new Blob([sheetSvg(sheet)], { type: "image/svg+xml" }), [sheet])
  const url = useObjectUrl(image)
  return url ? <img src={url} alt={`字帖第 ${number} 页`} draggable={false} /> : null
}

function pageStride(stack: HTMLDivElement | null) {
  const first = stack?.firstElementChild
  if (!first) return 0
  const box = first.getBoundingClientRect()
  const next = first.nextElementSibling
  return next ? next.getBoundingClientRect().top - box.top : box.height
}

function SheetPreview({ pages }: { pages: SheetPage[] }) {
  const [zoom, setZoom] = useState(100)
  const [range, setRange] = useState({ first: 0, last: 1 })
  const viewport = useRef<HTMLDivElement>(null)
  const stack = useRef<HTMLDivElement>(null)
  const lastPageCount = useRef(pages.length)
  const zoomAnchor = useRef<{ pageOffset: number; center: number } | null>(null)

  const updateRange = useCallback(() => {
    const container = viewport.current
    const stride = pageStride(stack.current)
    if (!container || !stride) return
    const top = Math.max(0, container.scrollTop)
    const first = Math.max(0, Math.floor(top / stride) - 1)
    const last = Math.floor((top + container.clientHeight) / stride) + 1
    setRange((current) =>
      current.first === first && current.last === last ? current : { first, last },
    )
  }, [])

  useLayoutEffect(() => {
    const container = viewport.current
    const anchor = zoomAnchor.current
    zoomAnchor.current = null
    if (!container) return
    if (pages.length !== lastPageCount.current) {
      lastPageCount.current = pages.length
      container.scrollTop = 0
    } else if (anchor) {
      container.scrollTop = anchor.pageOffset * pageStride(stack.current)
      container.scrollLeft = anchor.center * container.scrollWidth - container.clientWidth / 2
    }
    updateRange()
  }, [pages.length, updateRange, zoom])

  useEffect(() => {
    const container = viewport.current
    if (!container) return
    const observer = new ResizeObserver(updateRange)
    observer.observe(container)
    return () => observer.disconnect()
  }, [updateRange])

  function changeZoom(step: number) {
    const container = viewport.current
    const stride = pageStride(stack.current)
    if (!container || !stride) return
    zoomAnchor.current = {
      pageOffset: Math.max(0, container.scrollTop) / stride,
      center: (container.scrollLeft + container.clientWidth / 2) / container.scrollWidth,
    }
    setZoom(zoom + step)
  }

  return (
    <figure className="elw-preview">
      <div
        ref={viewport}
        className="elw-preview-pages"
        role="region"
        aria-label="字帖页面预览"
        tabIndex={pages.length ? 0 : undefined}
        onScroll={updateRange}
      >
        {pages.length ? (
          <div
            ref={stack}
            className="elw-preview-stack"
            style={{ "--elw-zoom": zoom / 100 } as CSSProperties}
          >
            {pages.map((sheet, index) => (
              <div className="elw-paper" key={index}>
                {index >= range.first && index <= range.last && (
                  <SheetImage sheet={sheet} number={index + 1} />
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="elw-empty elw-preview-empty">暂无可预览的字帖</p>
        )}
      </div>
      <div className="elw-preview-zoom" role="group" aria-label="预览缩放">
        <button
          type="button"
          aria-label="放大预览"
          title="放大预览"
          disabled={!pages.length || zoom === maxZoom}
          onClick={() => changeZoom(zoomStep)}
        >
          <Plus size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="缩小预览"
          title="缩小预览"
          disabled={!pages.length || zoom === minZoom}
          onClick={() => changeZoom(-zoomStep)}
        >
          <Minus size={18} aria-hidden="true" />
        </button>
        <span className="sr-only" role="status">
          缩放 {zoom}%
        </span>
      </div>
    </figure>
  )
}

export default function WordPrint({
  words,
  context,
  options,
  onOptionsChange,
  onPrintRequested,
}: {
  words: string[]
  context: Context
  options: SheetOptions
  onOptionsChange: (options: SheetOptions) => void
  onPrintRequested: (words: string[]) => void
}) {
  const fieldId = useId()
  const [text, setText] = useState(() => words.join("\n"))
  const draft = useMemo(() => readDraft(text), [text])
  const deferredDraft = useDeferredValue(draft)
  const pages = useMemo(
    () =>
      deferredDraft.words.length && !deferredDraft.invalidLine
        ? layoutSheet(deferredDraft.words, options)
        : [],
    [deferredDraft, options],
  )
  const ready = draft === deferredDraft && pages.length > 0
  const documentText = useMemo(() => (pages.length ? printDocument(pages) : undefined), [pages])
  const download = useMemo(() => {
    try {
      return pages.length ? sheetPdf(pages) : null
    } catch {
      return null
    }
  }, [pages])

  function update<K extends keyof SheetOptions>(setting: K, value: SheetOptions[K]) {
    onOptionsChange({ ...options, [setting]: value })
  }

  return (
    <div className="elw-print-layout">
      <SheetPreview pages={draft.words.length && !draft.invalidLine ? pages : []} />
      <aside className="elw-print-tools" aria-label="字帖设置">
        <div className="elw-print-summary">
          <h2>
            <label htmlFor={fieldId}>本次选词</label>
          </h2>
          <p className="elw-muted" id={`${fieldId}-hint`}>
            {draft.words.length} 个单词 · A4 · 每行一个单词或词组
          </p>
          <textarea
            className="elw-sheet-words"
            id={fieldId}
            rows={4}
            lang="en"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={draft.invalidLine ? true : undefined}
            aria-describedby={draft.invalidLine ? `${fieldId}-error` : `${fieldId}-hint`}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {draft.invalidLine && (
            <p className="eng-error" id={`${fieldId}-error`} role="alert">
              第 {draft.invalidLine} 行请输入 100 个字符以内的英文单词或词组。
            </p>
          )}
        </div>
        <div className="elw-print-fields">
          <h2>字帖设置</h2>
          <label className="elw-print-field">
            <span>字体</span>
            <select
              aria-label="字体"
              value={options.font}
              onChange={(event) => update("font", event.target.value as SheetFont)}
            >
              <option value="hand">网站手写体 · 常规</option>
              <option value="italic">网站手写体 · 斜体</option>
              <option value="shuyao">舒窈意大利斜体</option>
              <option value="press">印刷体</option>
            </select>
          </label>
          <label className="elw-print-field">
            <span>练习空行</span>
            <select
              aria-label="练习空行"
              value={options.blanks}
              onChange={(event) => update("blanks", Number(event.target.value))}
            >
              {blankRows.map((count) => (
                <option key={count} value={count}>
                  {count} 行
                </option>
              ))}
            </select>
          </label>
          <Swatches
            label="字色"
            colors={inkColors}
            value={options.ink}
            onChange={(color) => update("ink", color)}
          />
          <Swatches
            label="线格颜色"
            colors={gridColors}
            value={options.grid}
            onChange={(color) => update("grid", color)}
          />
        </div>
        <PrintActions
          key={ready ? JSON.stringify([text, options]) : "unavailable"}
          documentText={ready ? documentText : undefined}
          download={ready ? download : null}
          context={context}
          onPrintRequested={ready ? () => onPrintRequested(draft.words) : undefined}
        />
      </aside>
    </div>
  )
}
