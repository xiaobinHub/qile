const speakerPrefix = /^([ \t]*\p{L}[\p{L}\p{M}\d .’'-]{0,23}(?::(?=[ \t])|：))([ \t]*)/u

export function splitSentenceLine(line: string) {
  const [prefix = "", speaker = "", separator = ""] = line.match(speakerPrefix) ?? []
  return { speaker, separator, text: line.slice(prefix.length) }
}
