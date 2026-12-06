import { worksheetFonts, worksheetUnits, type OutlineFont } from "./fonts/worksheet-glyphs"
import type { SheetFont, SheetOptions } from "./word-sheet-options"

// All coordinates are in PostScript points. The preview, print frame and PDF use the same pages.
export const A4 = { width: 595.28, height: 841.89 }
type Label = { text: string; x: number; y: number; size: number; color: string; font: SheetFont }
export type SheetPage = { labels: Label[]; grid: string }
const left = 36,
  right = A4.width - left,
  top = 57
// Use the original worksheet tool's grid height, row pitch, and A4 row count.
const gridHeight = 35.2,
  rowHeight = 50,
  rowsPerPage = 15
const gap = gridHeight / 3,
  typeSize = gap / 0.518, // The approximate lowercase x-height of Arial and Helvetica.
  copyGap = 16
const n = (v: number) => Number(v.toFixed(3))
const paperText = "#46515e"
const printFamily = "Arial, Helvetica, sans-serif"
const outlineFonts = Object.keys(worksheetFonts) as OutlineFont[]
const outlineAliases: Record<string, string> = { "’": "'", "‐": "-", "‑": "-" }

function outlineGlyph(font: OutlineFont, char: string) {
  const key = outlineAliases[char] ?? char
  return worksheetFonts[font].glyphs[key] ?? worksheetFonts.hand.glyphs[key]
}

function outlineMeasure(text: string, font: OutlineFont, size: number) {
  let cursor = 0
  let min = 0
  let max = 0
  for (const char of text) {
    const [advance, , start, end] = outlineGlyph(font, char)!
    min = Math.min(min, cursor + start)
    max = Math.max(max, cursor + end)
    cursor += advance
  }
  const scale = size / worksheetUnits
  return { width: (Math.max(max, cursor) - min) * scale, inset: -min * scale }
}
function tint(hex: string, strength: number) {
  return (
    "#" +
    [1, 3, 5]
      .map((i) =>
        Math.round(255 + (parseInt(hex.slice(i, i + 2), 16) - 255) * strength)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  )
}
function splitLines(word: string, width: (s: string) => number) {
  const lines: string[] = []
  let line = ""
  for (const chunk of word.split(" ")) {
    if (line && width(line + " " + chunk) <= right - left - 10) {
      line += " " + chunk
      continue
    }
    if (line) lines.push(line)
    line = ""
    for (const ch of chunk) {
      if (line && width(line + ch) > right - left - 10) {
        lines.push(line)
        line = ""
      }
      line += ch
    }
  }
  if (line) lines.push(line)
  return lines
}
export function layoutSheet(words: string[], options: SheetOptions): SheetPage[] {
  const measure = document.createElement("canvas").getContext("2d")!
  measure.font = `${typeSize}px ${printFamily}`
  measure.fontKerning = "none"
  const pages: SheetPage[] = []
  let row = 0
  function nextPage() {
    pages.push({ labels: [], grid: options.grid })
    row = 0
  }
  nextPage()
  const faint = tint(options.ink, options.depth / 100)
  for (const word of words) {
    const preferred = options.font
    const font =
      preferred === "press" || Array.from(word).every((char) => outlineGlyph(preferred, char))
        ? preferred
        : "press"
    const size = font === "press" ? typeSize : (gap * worksheetUnits) / worksheetFonts[font].xHeight
    const measureLine = (text: string) =>
      font === "press"
        ? { width: measure.measureText(text.replace(/[‐‑]/g, "-")).width, inset: 0 }
        : outlineMeasure(text, font, size)
    const lines = splitLines(word, (text) => measureLine(text).width).map((text) => ({
      text,
      ...measureLine(text),
    }))
    if (!lines.length) continue
    const perRow =
      lines.length === 1
        ? Math.max(1, Math.floor((right - left - 8 + copyGap) / (lines[0].width + copyGap)))
        : 1
    const needed = Math.ceil(options.copies / perRow) * lines.length + options.blanks
    if (row >= rowsPerPage || (row && needed <= rowsPerPage && row + needed > rowsPerPage))
      nextPage()
    for (let copy = 0; copy < options.copies; copy += perRow) {
      for (const { text, width, inset } of lines) {
        if (row >= rowsPerPage) nextPage()
        const advance = width + copyGap
        for (let i = 0; i < Math.min(perRow, options.copies - copy); i++) {
          pages[pages.length - 1].labels.push({
            text,
            x: left + 4 + inset + i * advance,
            y: top + row * rowHeight + gap * 2,
            size,
            color: copy + i === 0 ? options.ink : faint,
            font,
          })
        }
        row++
      }
    }
    for (let i = 0; i < options.blanks; i++) {
      if (row >= rowsPerPage) nextPage()
      row++
    }
  }
  for (const [i, page] of pages.entries()) {
    const label = (text: string, x: number, y: number) =>
      page.labels.push({ text, x, y, size: 9, color: paperText, font: "press" })
    if (options.header) {
      label("Name: ____________________", left, 36)
      label("Date: ____ / ____ / ____", right - 103, 36)
    }
    if (options.footer) label(`${i + 1} / ${pages.length}`, right - 32, A4.height - 26)
  }
  return pages
}
function gridLines(draw: (y: number, dashed: boolean) => string) {
  const lines: string[] = []
  for (let row = 0; row < rowsPerPage; row++)
    for (let k = 0; k < 4; k++) {
      lines.push(draw(top + row * rowHeight + k * gap, k === 1 || k === 2))
    }
  return lines.join("\n")
}
function xml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}
function outlineCharacters(labels: Iterable<Label>, font: OutlineFont) {
  const characters = new Set<string>()
  for (const label of labels) {
    if (label.font === font) for (const char of label.text) characters.add(char)
  }
  return [...characters]
}
export function sheetSvg(page: SheetPage, prefix = "sheet") {
  const grid = gridLines(
    (y, dashed) =>
      `<path d="M${left} ${n(y)}H${right}"${dashed ? ' stroke-dasharray="2 2"' : ""}/>`,
  )
  const glyphId = (font: OutlineFont, char: string) => `${prefix}-${font}-${char.codePointAt(0)}`
  const paths = outlineFonts
    .flatMap((font) =>
      outlineCharacters(page.labels, font).map((char) => {
        const [, path] = outlineGlyph(font, char)!
        return path ? `<path id="${glyphId(font, char)}" d="${path}"/>` : ""
      }),
    )
    .join("")
  const text = page.labels
    .map((label) => {
      const color = xml(label.color)
      const source = xml(label.text)
      const x = n(label.x)
      const y = n(label.y)
      const font = label.font
      if (font !== "press") {
        let offset = 0
        const glyphs = Array.from(label.text, (char) => {
          const [advance, path] = outlineGlyph(font, char)!
          const use = path ? `<use href="#${glyphId(font, char)}" x="${n(offset)}"/>` : ""
          offset += advance
          return use
        }).join("")
        const scale = label.size / worksheetUnits
        return `<g fill="${color}" transform="translate(${x} ${y}) scale(${scale})"><title>${source}</title>${glyphs}</g>`
      }
      return `<text x="${x}" y="${y}" font-size="${n(label.size)}" fill="${color}">${source}</text>`
    })
    .join("")
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${A4.width} ${A4.height}" font-family="${printFamily}" font-kerning="none"><defs>${paths}</defs><rect width="100%" height="100%" fill="white"/><g fill="none" stroke="${xml(page.grid)}" stroke-width="0.55">${grid}</g>${text}</svg>`
}
export function printDocument(pages: SheetPage[]) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>单词字帖</title><style>@page{size:A4 portrait;margin:0}html,body{margin:0;padding:0}svg{display:block;width:210mm;height:297mm;break-inside:avoid;print-color-adjust:exact;-webkit-print-color-adjust:exact}svg+svg{break-before:page}</style></head><body>${pages.map((page, i) => sheetSvg(page, `sheet${i}`)).join("")}</body></html>`
}

// The word API also accepts right quotes and two Unicode hyphens.
const extraCodes: Record<string, number> = { "’": 146, "‐": 129, "‑": 141 }
const pdfCode = (char: string) => extraCodes[char] ?? char.charCodeAt(0)
function pdfText(value: string) {
  return Array.from(value, (ch) => {
    const code = pdfCode(ch)
    if (ch.length > 1 || code > 255)
      throw new Error("词条含 PDF 字体未覆盖的字符，请在打印窗口中存为 PDF。")
    return code.toString(16).padStart(2, "0")
  }).join("")
}
const fontResources: Record<SheetFont, string> = { press: "R", hand: "H", italic: "I", shuyao: "S" }
const outlineNames: Record<OutlineFont, string> = {
  hand: "WorksheetHand",
  italic: "WorksheetHandItalic",
  shuyao: "WorksheetShuyao",
}

function outlinePdfFont(
  font: OutlineFont,
  characters: string[],
  unicode: number,
  obj: (value: string) => number,
  stream: (value: string) => number,
) {
  // Type 3 character streams keep the SVG outlines searchable via ToUnicode.
  const bounds = worksheetFonts[font].pdfBounds.join(" ")
  const widths = new Array<number>(256).fill(0)
  const commands = { M: "m", L: "l", Z: "h" }
  const glyphs = characters
    .sort((a, b) => pdfCode(a) - pdfCode(b))
    .map((char) => {
      const code = pdfCode(char)
      const [width, path] = outlineGlyph(font, char)!
      widths[code] = width
      const outline = Array.from(path.matchAll(/([MLZ])([^MLZ]*)/g), ([, command, points]) =>
        `${points.trim()} ${commands[command as keyof typeof commands]}`.trim(),
      ).join("\n")
      const drawing = outline ? `\n1 0 0 -1 0 0 cm\n${outline}\nf` : ""
      const id = stream(`${width} 0 ${bounds} d1${drawing}`)
      return { code, id }
    })
  const first = glyphs[0].code
  const last = glyphs[glyphs.length - 1].code
  return obj(
    `<< /Type /Font /Subtype /Type3 /Name /${outlineNames[font]} /FontBBox [${bounds}] /FontMatrix [.001 0 0 .001 0 0] /CharProcs << ${glyphs.map(({ code, id }) => `/g${code} ${id} 0 R`).join(" ")} >> /Encoding << /Type /Encoding /Differences [${glyphs.map(({ code }) => `${code} /g${code}`).join(" ")}] >> /FirstChar ${first} /LastChar ${last} /Widths [${widths.slice(first, last + 1).join(" ")}] /Resources << >> /ToUnicode ${unicode} 0 R >>`,
  )
}
function rgb(hex: string) {
  return [1, 3, 5].map((i) => n(parseInt(hex.slice(i, i + 2), 16) / 255)).join(" ")
}
export function sheetPdf(pages: SheetPage[]) {
  // The file is ASCII throughout (text is hex encoded), so JS offsets equal PDF byte offsets.
  const objects: string[] = []
  function obj(value: string) {
    objects.push(value)
    return objects.length
  }
  function stream(value: string) {
    return obj(`<< /Length ${value.length} >>\nstream\n${value}\nendstream`)
  }
  obj("<< /Type /Catalog /Pages 2 0 R >>")
  obj("")
  const unicode = stream(
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /WordSheet def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <20> <7E> <0020> endbfrange 3 beginbfchar <81> <2010> <8D> <2011> <92> <2019> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end",
  )
  const regular = obj(
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [129 /hyphen 141 /hyphen] >> /ToUnicode ${unicode} 0 R >>`,
  )
  const resources = [`/R ${regular} 0 R`]
  const labels = pages.flatMap((page) => page.labels)
  for (const font of outlineFonts) {
    const characters = outlineCharacters(labels, font)
    if (characters.length) {
      const id = outlinePdfFont(font, characters, unicode, obj, stream)
      resources.push(`/${fontResources[font]} ${id} 0 R`)
    }
  }
  const fontDictionary = resources.join(" ")
  const ids = pages.map((page) => {
    const lines = gridLines(
      (y, dashed) =>
        `${dashed ? "[2 2]" : "[]"} 0 d ${left} ${n(A4.height - y)} m ${right} ${n(A4.height - y)} l S`,
    )
    const text = page.labels
      .map(
        (l) =>
          `BT /${fontResources[l.font]} ${n(l.size)} Tf ${rgb(l.color)} rg ${n(l.x)} ${n(A4.height - l.y)} Td <${pdfText(l.text)}> Tj ET`,
      )
      .join("\n")
    const contents = stream(`${rgb(page.grid)} RG 0.55 w\n${lines}\n${text}`)
    return obj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] /Resources << /Font << ${fontDictionary} >> >> /Contents ${contents} 0 R >>`,
    )
  })
  objects[1] = `<< /Type /Pages /Count ${ids.length} /Kids [${ids.map((id) => `${id} 0 R`).join(" ")}] >>`
  const chunks = ["%PDF-1.4\n"]
  let length = chunks[0].length
  const offsets = ["0000000000 65535 f \n"]
  objects.forEach((value, i) => {
    offsets.push(`${String(length).padStart(10, "0")} 00000 n \n`)
    const chunk = `${i + 1} 0 obj\n${value}\nendobj\n`
    chunks.push(chunk)
    length += chunk.length
  })
  chunks.push(
    `xref\n0 ${offsets.length}\n${offsets.join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
  )
  return new Blob(chunks, { type: "application/pdf" })
}
