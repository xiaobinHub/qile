import { useContext, useId, useState } from "react"
import { DatePicker } from "@shared/components/date-picker"
import { parseLocalDate } from "@shared/lib/local-date"
import { Loader2, X, Search } from "lucide-react"
import { Input } from "@shared/components/ui/input"
import { InputGroup, InputGroupInput } from "@shared/components/ui/input-group"
import { Button, SurfaceContext } from "../ui"
import {
  type Book,
  type CatalogBook,
  type Draft,
  exact,
  isbn13,
  suspicious,
  toWords,
  today,
  bookTitle,
  similarBook,
  applyCatalogBook,
  titleChange,
} from "./model"
import { PhotoButton, Scanner, thumbnail } from "./scanner"
import { BookLabel, Cover } from "./shared"

function FieldName({ children }: { children: string }) {
  return (
    <span>
      {children}
      <span className="zrd-required" aria-hidden="true">
        {" "}
        *
      </span>
    </span>
  )
}

function FinishDate({
  value,
  onChange,
  disabled,
}: {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const { context } = useContext(SurfaceContext)!
  const id = useId()
  // The screen's short edge keeps tablets on the shared picker in portrait and split view.
  const [nativeDate] = useState(
    () =>
      window.matchMedia("(pointer: coarse)").matches &&
      Math.min(window.screen.width, window.screen.height) <= 620,
  )
  const lastDay = today()
  const props = { id, value, disabled, "aria-label": "读完日期" }
  return (
    <div className="zrd-finish-date">
      <label htmlFor={id}>
        <FieldName>读完日期</FieldName>
      </label>
      {nativeDate ? (
        <Input
          {...props}
          type="date"
          required
          max={lastDay}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <DatePicker
          {...props}
          portalContainer={context.overlay}
          fixedSide="top"
          fixedWeeks
          popoverClassName="zrd-finish-calendar"
          disabledDates={{ after: parseLocalDate(lastDay)! }}
          onChange={(next) => {
            // The shared picker can deselect a day. A required date keeps the selection.
            if (next) onChange(next)
          }}
        />
      )}
    </div>
  )
}

export function Candidates({
  items,
  choose,
}: {
  items: CatalogBook[]
  choose: (book: CatalogBook) => void
}) {
  return (
    <div className="zsd-stack">
      <strong>请选择与实书一致的版本</strong>
      {items.map((book, i) => (
        <button type="button" className="zrd-row" key={i} onClick={() => choose(book)}>
          <Cover book={book} />
          <BookLabel book={book} />
          {book.words ? <span>{exact(book.words)}</span> : null}
        </button>
      ))}
    </div>
  )
}

export function Editor({
  value: d,
  others,
  update: patch,
  notify,
  lookup,
}: {
  value: Draft
  others: Book[]
  update: (change: Partial<Draft>) => void
  notify: (message: string) => void
  lookup: (scannedIsbn?: string) => void
}) {
  const [preview, setPreview] = useState(false)
  const isbnId = useId()
  const amount = toWords(d.amount)
  const suspect = suspicious(d)
  const similar = others.find((b) => similarBook(b, d))
  const bibliographicChange = (changes: Partial<Draft>) => patch({ distinct: false, ...changes })
  function changeIsbn(isbn: string): Partial<Draft> {
    const different = isbn13(isbn) !== isbn13(d.isbn)
    return !different
      ? { isbn }
      : {
          isbn,
          pages: null,
          year: "",
          author: "",
          publisher: "",
          candidates: undefined,
          ...(d.wordSource === "web" ? { amount: "", wordSource: "", pendingWords: null } : {}),
        }
  }
  async function select(file: File) {
    patch({ busy: "cover" })
    try {
      patch({ cover: await thumbnail(file), busy: undefined })
    } catch {
      patch({ busy: undefined })
      notify("无法读取这张图片，请换一张照片。")
    }
  }
  const verified = d.wordSource === "verified"
  const { candidates } = d
  return (
    <fieldset className="zrd-editor zsd-stack" disabled={!!d.busy} aria-busy={!!d.busy}>
      <div className="zrd-fields">
        <div className="zrd-cover-edit" role="group" aria-label="图书封面（必填）">
          {d.cover ? (
            <>
              <button
                type="button"
                className="zrd-zoom"
                aria-label="预览封面"
                aria-expanded={preview}
                onClick={() => setPreview(!preview)}
              >
                <Cover book={d} />
              </button>
              <Button
                className="zrd-remove"
                variant="outline"
                size="icon"
                aria-label="移除封面"
                onClick={() => {
                  setPreview(false)
                  patch({ cover: "" })
                }}
              >
                <X />
              </Button>
              <PhotoButton label="更换封面" className="zrd-cover-change" onPick={select} />
            </>
          ) : (
            <PhotoButton
              required
              className="zrd-cover-placeholder"
              label="上传封面"
              onPick={select}
            />
          )}
        </div>
        <div className="zrd-edit-isbn">
          <label htmlFor={isbnId}>
            <FieldName>ISBN</FieldName>
          </label>
          <InputGroup className="zrd-isbn-input">
            <InputGroupInput
              id={isbnId}
              required
              value={d.isbn}
              maxLength={80}
              autoCapitalize="characters"
              placeholder="10 位或 13 位书号"
              onChange={(e) => bibliographicChange(changeIsbn(e.target.value))}
            />
            <Scanner
              disabled={!!d.busy}
              onScan={(isbn) => {
                setPreview(false)
                lookup(isbn)
              }}
            />
          </InputGroup>
          <Button
            variant="outline"
            className="zrd-lookup"
            title="查找书目"
            aria-label="查找书目"
            aria-busy={d.busy === "lookup"}
            disabled={!d.isbn.trim()}
            onClick={() => lookup()}
          >
            {d.busy === "lookup" ? <Loader2 className="motion-safe:animate-spin" /> : <Search />}
            <span>查找书目</span>
          </Button>
        </div>
        <div className="zrd-edit-title">
          <label>
            <FieldName>书名</FieldName>
            <Input
              required
              value={d.typedTitle ?? bookTitle(d)}
              maxLength={665}
              placeholder="请输入书名"
              onChange={(e) => bibliographicChange(titleChange(e.target.value, d))}
            />
          </label>
        </div>
        <div className="zrd-edit-bottom">
          <label>
            <span className="zrd-word-label">
              <FieldName>字数</FieldName>
              {!!amount && d.wordSource === "web" && !suspect && (
                <span className="zsd-muted" aria-hidden="true" title={exact(amount)}>
                  来自小花生
                </span>
              )}
            </span>
            <Input
              required
              value={d.amount}
              inputMode="numeric"
              pattern="[0-9]+"
              maxLength={16}
              placeholder="请输入全书字数"
              onChange={(e) =>
                patch({ amount: e.target.value, wordSource: e.target.value ? "manual" : "" })
              }
            />
          </label>
          <FinishDate value={d.date} disabled={!!d.busy} onChange={(date) => patch({ date })} />
        </div>
      </div>
      {preview && d.cover && (
        <button
          type="button"
          className="zrd-preview"
          aria-label="收起封面"
          onClick={() => setPreview(false)}
        >
          <Cover book={d} />
        </button>
      )}
      {(suspect || verified) && (
        <div className="zrd-review">
          <span>{verified ? "字数已核对" : "请核对单册版权页，确认字数后再保存。"}</span>
          <Button
            variant="outline"
            aria-pressed={verified}
            onClick={() =>
              patch(
                verified
                  ? { wordSource: "manual", pendingWords: amount }
                  : { wordSource: "verified" },
              )
            }
          >
            {verified ? "撤销核对" : "确认字数"}
          </Button>
        </div>
      )}
      {candidates && (
        <>
          <Candidates
            items={candidates.items}
            choose={(book) => patch(applyCatalogBook(d, book, candidates.refresh))}
          />
          <Button variant="outline" onClick={() => patch({ candidates: undefined })}>
            跳过查找
          </Button>
        </>
      )}
      {similar && (
        <div className="zrd-review">
          <span>
            《{bookTitle(similar)}》已于 {similar.date} 读完
          </span>
          <Button
            variant="outline"
            aria-pressed={!!d.distinct}
            onClick={() => patch({ distinct: !d.distinct })}
          >
            {d.distinct ? "已确认不同版本" : "确认是不同版本"}
          </Button>
        </div>
      )}
    </fieldset>
  )
}
