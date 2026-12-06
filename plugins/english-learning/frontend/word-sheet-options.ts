import type { OutlineFont } from "./fonts/worksheet-glyphs"

export type SheetFont = OutlineFont | "press"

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
