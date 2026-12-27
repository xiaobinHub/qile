import { AudioLines, Volume2 } from "lucide-react"
import type { Definition, Example, Phone, Player, Sense } from "./dictionary"

const names: Record<string, string> = {
  "n.": "名词",
  "v.": "动词",
  "vt.": "及物动词",
  "vi.": "不及物动词",
  "adj.": "形容词",
  "adv.": "副词",
  "prep.": "介词",
  "conj.": "连词",
  "pron.": "代词",
  "num.": "数词",
  "art.": "冠词",
  "aux.": "助动词",
  "int.": "感叹词",
  "interj.": "感叹词",
  "det.": "限定词",
  "abbr.": "缩写",
  "phr.": "短语",
  "【名】": "专有名词",
}

type ContentProps = { data: Definition; source: string; player: Player }

export function Phones({
  phones,
  player,
  label = "",
}: {
  phones: Phone[]
  player: Player
  label?: string
}) {
  return (
    <div className="eld-phones">
      {phones.map(({ locale, ipa, voice }) => {
        const region = locale === "uk" ? "英" : "美"
        const id = [label, locale, ipa].join("-")
        const active = player.playing === id
        const text = (
          <>
            <span>
              {region}
              {!ipa && "音"}
            </span>
            {ipa && <b lang="en">/{ipa}/</b>}
          </>
        )
        return voice ? (
          <button
            key={id}
            type="button"
            className="eld-phone"
            aria-pressed={active}
            aria-label={[label, region + "音", ipa].filter(Boolean).join(" ")}
            title={voice.phonetic ? "按此音标播放" : "播放有道词头" + region + "音"}
            onClick={() => player.play(id, voice)}
          >
            {text}
            {active ? <AudioLines size={20} /> : <Volume2 size={20} />}
          </button>
        ) : (
          <span className="eld-phone" key={id}>
            {text}
          </span>
        )
      })}
    </div>
  )
}

function Highlight({ text, source }: { text: string; source: string }) {
  const pattern = source.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  return text
    .split(new RegExp("\\b(" + pattern + "(?:s|es|ed|ing|d)?)\\b", "ig"))
    .map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))
}

function Sentence({ example, source }: { example: Example; source: string }) {
  return (
    <>
      <p lang="en">
        <Highlight text={example.en} source={source} />
      </p>
      <p className="eld-sub">{example.zh}</p>
    </>
  )
}

export function Examples({ data, source, player }: ContentProps) {
  const attached = new Map<number, string[]>()
  for (const sense of data.senses) {
    for (const id of sense.examples) {
      const labels = attached.get(id) ?? []
      labels.push([sense.pos, sense.zh].join(" "))
      attached.set(id, labels)
    }
  }
  return (
    <div className="eld-examples">
      <h2>
        双语例句 <small>{data.examples.length} 条</small>
      </h2>
      {data.examples.map((example, i) => {
        const id = "example-" + i
        const playing = player.playing === id
        return (
          <div className="eld-numbered" key={id}>
            <span className="eld-number">{i + 1}</span>
            <div>
              <Sentence example={example} source={source} />
              {attached.has(i) && <small>{attached.get(i)?.join("、")}</small>}
              {example.source && <small>{example.source}</small>}
            </div>
            {example.playable && (
              <button
                type="button"
                className="eld-play"
                aria-label={"例句 " + (i + 1) + " 发音"}
                aria-pressed={playing}
                onClick={() => player.play(id, example.en)}
              >
                {playing ? <AudioLines size={19} /> : <Volume2 size={19} />}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

type ReadingLabel = { name: string; phones: Phone[] }
type MeaningRow = { sense?: Sense; reading?: ReadingLabel }

function meaningRows(data: Definition) {
  // Keep shared pronunciation controls on the first matching sense, without
  // splitting the definitions into separate panels or renumbering by word class.
  const bySound = new Map<string, { title: string; indices: number[]; phones: Phone[] }>()
  for (const reading of data.readings) {
    const key = [...reading.phones].sort((a, b) => a - b).join(",")
    const group = bySound.get(key)
    if (group) group.indices.push(...reading.senses)
    else
      bySound.set(key, {
        title: reading.title,
        indices: [...reading.senses],
        phones: reading.phones.map((id) => data.phones[id]),
      })
  }

  const rows: MeaningRow[] = data.senses.map((sense) => ({ sense }))
  for (const { title, indices, phones } of bySound.values()) {
    const positions = [...new Set(indices.map((id) => data.senses[id].pos).filter(Boolean))]
    const name = title || positions.map((p) => (Object.hasOwn(names, p) ? names[p] : p)).join("、")
    const reading = { name, phones }
    if (indices.length) rows[Math.min(...indices)].reading = reading
    else rows.push({ reading })
  }
  return rows
}

// Keep comma-separated synonyms and parenthetical usage notes together.
function splitMeanings(zh: string) {
  const lines: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < zh.length; i++) {
    const char = zh[i]
    if ("（(【[".includes(char)) depth++
    else if ("）)】]".includes(char) && depth) depth--
    else if (!depth && "；;\n".includes(char)) {
      lines.push(zh.slice(start, i).trim())
      start = i + 1
    }
  }
  lines.push(zh.slice(start).trim())
  return lines.filter(Boolean)
}

function groupMeanings(data: Definition) {
  // Follow the full entry's part-of-speech order, even if the learning dictionary differs.
  const order = [...new Set(data.senses.map((sense) => sense.pos))]
  const rank = (pos: string) => (order.includes(pos) ? order.indexOf(pos) : order.length)
  const common = [...(data.commonMeanings ?? [])].sort((a, b) => rank(a.pos) - rank(b.pos))
  const remaining = new Map<string, Map<string, ReadingLabel[]>>()
  const illustrated: { sense: Sense; reading?: ReadingLabel; example: Example }[] = []
  const shown = new Set<string>()
  const key = (pos: string, text: string) => pos + "|" + text.normalize("NFKC").replace(/\s/g, "")
  for (const { pos, zh } of common) {
    for (const line of splitMeanings(zh)) shown.add(key(pos, line))
  }
  for (const sense of data.senses) {
    if (data.examples[sense.examples[0]]) {
      for (const line of splitMeanings(sense.zh)) shown.add(key(sense.pos, line))
    }
  }

  function add(pos: string, zh: string, reading?: ReadingLabel) {
    const lines = splitMeanings(zh).filter((line) => reading || !shown.has(key(pos, line)))
    if (!lines.length) return
    const group = remaining.get(pos) ?? new Map<string, ReadingLabel[]>()
    remaining.set(pos, group)
    for (const line of lines) {
      if (!group.has(line)) group.set(line, [])
    }
    if (reading) group.get(lines[0])?.push(reading)
  }

  for (const { pos, zh } of data.summaries) add(pos, zh)
  // Resolve reading indices before separating senses. Unrelated bilingual
  // examples elsewhere in the entry do not belong to a particular meaning.
  for (const { sense, reading } of meaningRows(data)) {
    const example = sense && data.examples[sense.examples[0]]
    if (sense && example) illustrated.push({ sense, reading, example })
    else if (sense) add(sense.pos || sense.detail, sense.zh, reading)
    else if (reading) add("", reading.name, reading)
  }
  return { common, remaining, illustrated }
}

function ReadingPhones({
  reading,
  zh,
  player,
}: {
  reading: ReadingLabel
  zh: string
  player: Player
}) {
  return (
    <div className="eld-reading">
      {reading.name && reading.name !== zh && <small>{reading.name}</small>}
      <Phones phones={reading.phones} player={player} label={reading.name} />
    </div>
  )
}

export function Summary({ data }: { data: Definition }) {
  const { common } = groupMeanings(data)
  if (!common.length) return null
  return (
    <div className="eld-summary">
      {common.map(({ pos, zh }) => (
        <div className="eld-summary-group" key={pos}>
          {pos && <span className="eld-pos">{pos}</span>}
          <p>{zh}</p>
        </div>
      ))}
    </div>
  )
}

export function Meanings({ data, source, player }: ContentProps) {
  const { common, remaining, illustrated } = groupMeanings(data)
  if (!common.length && !remaining.size && !illustrated.length) {
    return <p className="eld-notice">暂未取得中文释义，可在有道词典查看原词条。</p>
  }
  return (
    <>
      {!!illustrated.length && (
        <section className="eld-meanings">
          <h2>释义与例句</h2>
          <ol className="eld-senses">
            {illustrated.map(({ sense, reading, example }, index) => {
              const pos = sense.detail || sense.pos
              return (
                <li className="eld-numbered" key={index}>
                  {illustrated.length > 1 && (
                    <span className="eld-number" aria-hidden="true">
                      {index + 1}
                    </span>
                  )}
                  <div>
                    <h3>
                      {pos && <span className="eld-pos">{pos}</span>}
                      {sense.zh}
                    </h3>
                    {reading && <ReadingPhones reading={reading} zh={sense.zh} player={player} />}
                    <Sentence example={example} source={source} />
                  </div>
                </li>
              )
            })}
          </ol>
        </section>
      )}
      {!!remaining.size && (
        <section className="eld-remaining">
          <h2>其他释义</h2>
          {Array.from(remaining, ([pos, lines]) => (
            <div className="eld-summary-group" key={pos}>
              {pos && <span className="eld-pos">{pos}</span>}
              <div>
                {Array.from(lines, ([zh, readings]) => (
                  <div className="eld-brief" key={zh}>
                    <p>{zh}</p>
                    {readings.map((reading, i) => (
                      <ReadingPhones key={i} reading={reading} zh={zh} player={player} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </section>
      )}
      {data.readings.some((r) => r.reviewed) && (
        <small className="eld-reviewed">读音与用法由本地校对</small>
      )}
    </>
  )
}

export function Forms({ data }: { data: Definition }) {
  return (
    <div className="eld-forms">
      {!!data.forms.length && (
        <>
          <h2>词形变化</h2>
          <dl>
            {data.forms.map(({ name, value }, i) => (
              <div key={i}>
                <dt>{name}</dt>
                <dd lang="en">{value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {!!data.phrases.length && (
        <>
          <h2>
            常用短语 <small>{data.phrases.length} 条</small>
          </h2>
          <dl>
            {data.phrases.map(({ en, zh }, i) => (
              <div key={i}>
                <dt lang="en">{en}</dt>
                <dd>{zh}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  )
}
