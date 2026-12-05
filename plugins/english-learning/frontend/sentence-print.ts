import { splitSentenceLine } from "./sentence-lines"

function escapeText(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function plainParagraphs(text: string) {
  return text
    .split("\n")
    .map((line) => `<p>${escapeText(line)}</p>`)
    .join("")
}

function originalText(source: string) {
  const lines = source.split("\n").map(splitSentenceLine)
  const dialogueClass = lines.some(({ speaker }) => speaker) ? ' class="dialogue"' : ""
  const paragraphs = lines.map(({ speaker, separator, text }) => {
    const label = speaker
      ? `<strong class="speaker">${escapeText(speaker + separator)}</strong>`
      : ""
    return `<p>${label}${escapeText(text)}</p>`
  })
  return `<div lang="en"${dialogueClass}>${paragraphs.join("")}</div>`
}

export function sentencePrintDocument(cards: { source: string; translation: string }[]) {
  const body = cards.map(({ source, translation }) => {
    const translated = translation
      ? `<div class="translation" lang="zh-CN">${plainParagraphs(translation)}</div>`
      : ""
    return `<article>${originalText(source)}${translated}</article>`
  })
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>句子练习</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 17mm 20mm 19mm;
      @top-left { content: "句子练习"; font: 600 10pt system-ui, sans-serif; color: #46505e; }
      @bottom-right { content: counter(page); font: 9pt system-ui, sans-serif; color: #46505e; }
    }
    body { margin: 0; color: #202731; font: 12.5pt/1.55 Georgia, "Times New Roman", serif; }
    article, p, .translation { page-break-inside: avoid; break-inside: avoid-page; }
    article + article { margin-top: 5mm; border-top: 0.65pt solid #a8b1ba; padding-top: 4mm; }
    p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; orphans: 2; widows: 2; }
    p + p { margin-top: 2mm; }
    .dialogue { --speaker-width: 24mm; }
    .dialogue p { padding-inline-start: var(--speaker-width); }
    .speaker {
      display: inline-block;
      box-sizing: border-box;
      inline-size: var(--speaker-width);
      margin-inline-start: calc(-1 * var(--speaker-width));
      padding-block-start: 0.23em;
      padding-inline-end: 3mm;
      color: #3c4654;
      font: 650 10pt/1.4 system-ui, sans-serif;
      vertical-align: top;
    }
    .translation { margin-top: 4mm; color: #3c4654; font: 11pt/1.6 system-ui, sans-serif; }
  </style>
</head>
<body><main>${body.join("")}</main></body>
</html>`
}
