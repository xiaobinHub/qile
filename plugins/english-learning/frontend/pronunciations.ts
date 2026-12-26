import type { Definition, Phone } from "./dictionary"

const accents = ["uk", "us"] as const

export function headwordPhones(data: Definition): Phone[] {
  return accents.flatMap((locale) => {
    const head = data.headwordPhones?.find((p) => p.locale === locale)
    // Older saved entries contain only individual readings, in provider order per accent.
    const variants = data.phones.filter((p) => p.locale === locale)
    const ipa =
      head?.ipa ||
      variants
        .map((p) => p.ipa)
        .filter(Boolean)
        .join("; ")
    const voice = head ? head.voice : variants.find((p) => p.voice)?.voice
    if (!ipa && !voice) return []
    return [{ locale, ipa, pos: [], voice: voice ? { ...voice, phonetic: "" } : null }]
  })
}
