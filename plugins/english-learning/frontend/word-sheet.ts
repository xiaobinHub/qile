import { patrickHand } from "./fonts/patrick-hand"

// All coordinates are in PostScript points. The preview, print frame and PDF use the same pages.
export const A4 = { width: 595.28, height: 841.89 }
export type SheetFont = "hand" | "italic" | "press"
export type SheetOptions = {
  copies: number
  blanks: number
  font: SheetFont
  ink: string
  depth: number
  grid: string
  header: boolean
  footer: boolean
}
export const defaultSheet: SheetOptions = {
  copies: 4,
  blanks: 2,
  font: "hand",
  ink: "#34404a",
  depth: 40,
  grid: "#a0a6ad",
  header: true,
  footer: true,
}
type Label = { text: string; x: number; y: number; size: number; color: string; font: SheetFont }
export type SheetPage = { labels: Label[]; grid: string }
const left = 36,
  right = A4.width - left,
  top = 57,
  rowHeight = 46,
  rowsPerPage = 16
const gap = 8.5,
  typeSize = 16.4,
  handSize = gap / 0.467, // Patrick Hand's x-height is 467 of 1000 units.
  copyGap = 16
const n = (v: number) => Number(v.toFixed(3))
const paperText = "#46515e"
const printFamily = "Arial, Helvetica, sans-serif"
const italicFamily = "'Times New Roman', Times, serif"
function handGlyph(char: string) {
  return patrickHand[char === "‐" || char === "‑" ? 45 : char.codePointAt(0)!]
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
  measure.font =
    options.font === "italic"
      ? `italic ${typeSize}px ${italicFamily}`
      : `${typeSize}px ${printFamily}`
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
    const font =
      options.font === "hand" && !Array.from(word).every(handGlyph) ? "press" : options.font
    const size = font === "hand" ? handSize : typeSize
    const width = (text: string) =>
      font === "hand"
        ? Array.from(text).reduce((sum, char) => sum + handGlyph(char)![0], 0) * (size / 1000)
        : measure.measureText(text.replace(/[‐‑]/g, "-")).width
    const lines = splitLines(word, width)
    if (!lines.length) continue
    const perRow =
      lines.length === 1
        ? Math.max(1, Math.floor((right - left - 8 + copyGap) / (width(lines[0]) + copyGap)))
        : 1
    const needed = Math.ceil(options.copies / perRow) * lines.length + options.blanks
    if (row >= rowsPerPage || (row && needed <= rowsPerPage && row + needed > rowsPerPage))
      nextPage()
    for (let copy = 0; copy < options.copies; copy += perRow) {
      for (const line of lines) {
        if (row >= rowsPerPage) nextPage()
        const advance = width(line) + copyGap
        for (let i = 0; i < Math.min(perRow, options.copies - copy); i++) {
          pages[pages.length - 1].labels.push({
            text: line,
            x: left + 4 + i * advance,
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
function handCharacters(labels: Label[]) {
  const characters = new Set<string>()
  for (const label of labels) {
    if (label.font === "hand") for (const char of label.text) characters.add(char)
  }
  return [...characters]
}
export function sheetSvg(page: SheetPage, prefix = "hand") {
  const grid = gridLines(
    (y, dashed) =>
      `<path d="M${left} ${n(y)}H${right}"${dashed ? ' stroke-dasharray="2 2"' : ""}/>`,
  )
  const glyphId = (char: string) => `${prefix}-${char.codePointAt(0)}`
  const paths = handCharacters(page.labels)
    .filter((char) => handGlyph(char)![1])
    .map((char) => `<path id="${glyphId(char)}" d="${handGlyph(char)![1]}"/>`)
    .join("")
  const text = page.labels
    .map((label) => {
      const color = xml(label.color)
      const source = xml(label.text)
      const x = n(label.x)
      const y = n(label.y)
      if (label.font === "hand") {
        let offset = 0
        const glyphs = Array.from(label.text, (char) => {
          const [advance, path] = handGlyph(char)!
          const use = path ? `<use href="#${glyphId(char)}" x="${offset}"/>` : ""
          offset += advance
          return use
        }).join("")
        const scale = label.size / 1000
        return `<g fill="${color}" transform="translate(${x} ${y}) scale(${scale} ${-scale})"><title>${source}</title>${glyphs}</g>`
      }
      const italic =
        label.font === "italic" ? ` font-family="${italicFamily}" font-style="italic"` : ""
      return `<text x="${x}" y="${y}" font-size="${label.size}" fill="${color}"${italic}>${source}</text>`
    })
    .join("")
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${A4.width} ${A4.height}" font-family="${printFamily}" font-kerning="none"><defs>${paths}</defs><rect width="100%" height="100%" fill="white"/><g fill="none" stroke="${xml(page.grid)}" stroke-width="0.55">${grid}</g>${text}</svg>`
}
export function printDocument(pages: SheetPage[]) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>单词字帖</title><style>@page{size:A4 portrait;margin:0}html,body{margin:0;padding:0}svg{display:block;width:210mm;height:297mm;break-inside:avoid;print-color-adjust:exact;-webkit-print-color-adjust:exact}svg+svg{break-before:page}</style></head><body>${pages.map((page, i) => sheetSvg(page, `hand${i}`)).join("")}</body></html>`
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
function handPdfFont(
  characters: string[],
  unicode: number,
  obj: (value: string) => number,
  stream: (value: string) => number,
) {
  // Type 3 character streams keep the SVG outlines searchable via ToUnicode.
  const bounds = "-543 -312 920 1042"
  const widths = new Array<number>(256).fill(0)
  const commands = { M: "m", L: "l", C: "c", Z: "h" }
  const glyphs = characters
    .sort((a, b) => pdfCode(a) - pdfCode(b))
    .map((char) => {
      const code = pdfCode(char)
      const [width, path] = handGlyph(char)!
      widths[code] = width
      const outline = Array.from(path.matchAll(/([MLCZ])([^MLCZ]*)/g), ([, command, points]) =>
        `${points.trim()} ${commands[command as keyof typeof commands]}`.trim(),
      ).join("\n")
      const id = stream(`${width} 0 ${bounds} d1${outline ? `\n${outline}\nf` : ""}`)
      return { code, id }
    })
  const first = glyphs[0].code
  const last = glyphs[glyphs.length - 1].code
  return obj(
    `<< /Type /Font /Subtype /Type3 /Name /WorksheetHand /FontBBox [${bounds}] /FontMatrix [.001 0 0 .001 0 0] /CharProcs << ${glyphs.map(({ code, id }) => `/g${code} ${id} 0 R`).join(" ")} >> /Encoding << /Type /Encoding /Differences [${glyphs.map(({ code }) => `${code} /g${code}`).join(" ")}] >> /FirstChar ${first} /LastChar ${last} /Widths [${widths.slice(first, last + 1).join(" ")}] /Resources << >> /ToUnicode ${unicode} 0 R >>`,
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
  const fonts = ["Helvetica", "Times-Italic"].map((font) =>
    obj(
      `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [129 /hyphen 141 /hyphen] >> /ToUnicode ${unicode} 0 R >>`,
    ),
  )
  const characters = [...new Set(pages.flatMap((page) => handCharacters(page.labels)))]
  const hand = characters.length ? handPdfFont(characters, unicode, obj, stream) : undefined
  const ids = pages.map((page) => {
    const lines = gridLines(
      (y, dashed) =>
        `${dashed ? "[2 2]" : "[]"} 0 d ${left} ${n(A4.height - y)} m ${right} ${n(A4.height - y)} l S`,
    )
    const text = page.labels
      .map(
        (l) =>
          `BT /${l.font === "hand" ? "H" : l.font === "italic" ? "I" : "R"} ${n(l.size)} Tf ${rgb(l.color)} rg ${n(l.x)} ${n(A4.height - l.y)} Td <${pdfText(l.text)}> Tj ET`,
      )
      .join("\n")
    const contents = stream(`${rgb(page.grid)} RG 0.55 w\n${lines}\n${text}`)
    return obj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] /Resources << /Font << /R ${fonts[0]} 0 R /I ${fonts[1]} 0 R${hand ? ` /H ${hand} 0 R` : ""} >> >> /Contents ${contents} 0 R >>`,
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
