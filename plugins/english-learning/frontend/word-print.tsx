import { useEffect, useMemo, useState } from "react"
import { Check, ChevronLeft, ChevronRight, Download } from "lucide-react"
import { PrintButton } from "./print-button"
import type { Context } from "./shared"
import {
  layoutSheet,
  printDocument,
  sheetPdf,
  sheetSvg,
  type SheetFont,
  type SheetOptions,
} from "./word-sheet"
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
}: {
  documentText: string
  download: Blob | null
  context: Context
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
      {!download && <p className="elw-muted">可在打印窗口中将这份字帖存为 PDF。</p>}
    </div>
  )
}

export function WordPrint({
  words,
  context,
  options,
  onOptionsChange,
}: {
  words: string[]
  context: Context
  options: SheetOptions
  onOptionsChange: (options: SheetOptions) => void
}) {
  const [page, setPage] = useState(0)
  const pages = useMemo(() => layoutSheet(words, options), [words, options])
  const currentPage = Math.min(page, pages.length - 1)
  const documentText = useMemo(() => printDocument(pages), [pages])
  const documentKey = JSON.stringify([words, options])
  const preview = useMemo(
    () => new Blob([sheetSvg(pages[currentPage])], { type: "image/svg+xml" }),
    [pages, currentPage],
  )
  const download = useMemo(() => {
    try {
      return sheetPdf(pages)
    } catch {
      return null
    }
  }, [pages])
  const previewUrl = useObjectUrl(preview)

  function update<K extends keyof SheetOptions>(setting: K, value: SheetOptions[K]) {
    setPage(0)
    onOptionsChange({ ...options, [setting]: value })
  }

  return (
    <div className="elw-print-layout">
      <figure className="elw-preview">
        <div className="elw-paper">
          {previewUrl && <img src={previewUrl} alt={`字帖第 ${currentPage + 1} 页`} />}
        </div>
        <figcaption className="elw-pager elw-muted">
          {pages.length > 1 ? (
            <>
              <button
                type="button"
                aria-label="上一页"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <span aria-live="polite">
                第 {currentPage + 1} / {pages.length} 页
              </span>
              <button
                type="button"
                aria-label="下一页"
                disabled={currentPage + 1 === pages.length}
                onClick={() => setPage(currentPage + 1)}
              >
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </>
          ) : (
            "第 1 页预览"
          )}
        </figcaption>
      </figure>
      <aside className="elw-print-tools" aria-label="字帖设置">
        <div className="elw-print-summary">
          <h2>本次选词</h2>
          <p className="elw-muted">{words.length} 个单词 · A4</p>
          <p className="elw-sheet-words" lang="en">
            {words.join(" · ")}
          </p>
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
              <option value="hand">手写体</option>
              <option value="italic">斜体</option>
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
          key={documentKey}
          documentText={documentText}
          download={download}
          context={context}
        />
      </aside>
    </div>
  )
}
