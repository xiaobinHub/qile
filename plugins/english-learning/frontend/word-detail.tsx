import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { ArrowLeft, ArrowUpRight, ChevronRight, Pencil, Search } from "lucide-react"
import { useLookup, usePronunciation } from "./dictionary"
import { EntryDialog } from "./entry-dialog"
import { headwordPhones } from "./pronunciations"
import { Examples, Forms, Meanings, Phones, Summary } from "./word-meanings"
import type { Context, Word } from "./shared"
import "./word-detail.css"

type EntryProps = { context: Context; word: Word; refresh: () => Promise<void> }

function Loading({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div className="eld-status" role="status">
      {error ? (
        <>
          <p>{error}</p>
          <button type="button" onClick={retry}>
            重新查询
          </button>
        </>
      ) : (
        "正在查询有道词典…"
      )}
    </div>
  )
}

function More({ result }: { result: ReturnType<typeof useLookup<"more">> }) {
  return (
    <div className="eld-more">
      {!result.data ? (
        <Loading {...result} />
      ) : result.data.sections.length ? (
        result.data.sections.map(({ title, items }, i) => (
          <details key={title} open={i === 0}>
            <summary>
              {title} <small>{items.length} 条</small>
            </summary>
            {items.map(({ label, text, note }, index) => (
              <div key={index} className={label && title === "英英释义" ? "eld-gloss" : undefined}>
                {label && <b>{label}</b>}
                <p>{text}</p>
                {note && <p className="eld-sub">{note}</p>}
              </div>
            ))}
          </details>
        ))
      ) : (
        <p className="eld-notice">该词条暂时没有更多用法。</p>
      )}
    </div>
  )
}

function Entry({ context, word, refresh }: EntryProps) {
  const [tab, setTab] = useState("释义与发音")
  const [requestedMore, setRequestedMore] = useState(false)
  const [editing, setEditing] = useState<HTMLButtonElement>()
  const heading = useRef<HTMLHeadingElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const prefix = useId()
  const core = useLookup(context, word, "core")
  const more = useLookup(context, word, "more", requestedMore)
  const player = usePronunciation(context)
  const { source } = word
  const data = core.data && "senses" in core.data ? core.data : undefined
  const headword = data ? headwordPhones(data) : []
  const suggestions = core.data && "suggestions" in core.data ? core.data.suggestions : undefined
  const tabs = ["释义与发音"]
  if (data?.forms.length || data?.phrases.length)
    tabs.push(data.forms.length ? "词形与短语" : "常用短语")
  if (data?.examples.length) tabs.push("双语例句")
  tabs.push("更多用法")

  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    // A successful manual retry can fill a blank row after polling has stopped.
    if (!word.gloss && data?.state === "matched" && data.commonMeanings?.length) void refresh()
  }, [data, word.gloss, refresh])
  function visit(value: string) {
    if (value === tab) return
    player.stop()
    if (value === "更多用法") setRequestedMore(true)
    setTab(value)
    panel.current?.scrollTo(0, 0)
  }
  return (
    <article className="eld-entry" aria-label="单词详情">
      <header className="eld-heading">
        <h1 tabIndex={-1} ref={heading} lang="en">
          {source}
        </h1>
        <a
          href={
            "https://dict.youdao.com/result?" + new URLSearchParams({ word: source, lang: "en" })
          }
          target="_blank"
          rel="noreferrer noopener"
        >
          有道词典 <ArrowUpRight size={18} />
        </a>
        {!!headword.length && <Phones phones={headword} player={player} />}
        {data && <Summary data={data} />}
      </header>
      {data && (
        <div className="eld-tabs" role="tablist" aria-label="词条内容">
          {tabs.map((value, i) => (
            <button
              type="button"
              key={value}
              id={prefix + i}
              role="tab"
              aria-selected={tab === value}
              aria-controls={prefix + "panel"}
              tabIndex={tab === value ? 0 : -1}
              onClick={() => visit(value)}
              onKeyDown={(event) => {
                const next =
                  event.key === "ArrowLeft"
                    ? i - 1
                    : event.key === "ArrowRight"
                      ? i + 1
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? tabs.length - 1
                          : undefined
                if (next === undefined) return
                event.preventDefault()
                const index = (next + tabs.length) % tabs.length
                event.currentTarget.parentElement?.querySelectorAll("button")[index]?.focus()
                visit(tabs[index])
              }}
            >
              {value}
            </button>
          ))}
        </div>
      )}
      {player.failed && (
        <p className="eld-notice" role="alert">
          发音播放失败，请检查网络后再次点击发音按钮。
        </p>
      )}
      <div
        ref={panel}
        className="eld-panel"
        tabIndex={0}
        {...(data && {
          id: prefix + "panel",
          role: "tabpanel",
          "aria-labelledby": prefix + tabs.indexOf(tab),
        })}
      >
        {suggestions ? (
          <div className="eld-status" role="status">
            <h2>没有找到这个词条</h2>
            {!!suggestions.length && (
              <p>
                你想查的是 <b lang="en">{suggestions.join("、")}</b> 吗？
              </p>
            )}
            <button type="button" onClick={(event) => setEditing(event.currentTarget)}>
              <Pencil size={16} />
              修改拼写
            </button>
          </div>
        ) : !data ? (
          <Loading {...core} />
        ) : tab === "释义与发音" ? (
          <Meanings data={data} source={source} player={player} />
        ) : tab === "双语例句" ? (
          <Examples data={data} source={source} player={player} />
        ) : tab === "更多用法" ? (
          <More result={more} />
        ) : (
          <Forms data={data} />
        )}
      </div>
      {editing && (
        <EntryDialog
          context={context}
          kind="word"
          change={{ action: "edit", entry: word, anchor: editing }}
          close={() => setEditing(undefined)}
          saved={refresh}
        />
      )}
    </article>
  )
}

export default function WordDetail({
  context,
  word,
  words,
  refresh,
  choose,
  back,
}: EntryProps & {
  words: Word[]
  choose: (id: string) => void
  back: () => void
}) {
  const [search, setSearch] = useState("")
  const current = useRef<HTMLButtonElement>(null)
  const query = search.trim().toLowerCase()
  const filtered = query ? words.filter((w) => w.source.toLowerCase().includes(query)) : words
  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" })
  }, [word.id, query])

  return (
    <section
      className="eld-page"
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.preventDefault()
          back()
        }
      }}
    >
      <aside aria-label="单词书目录">
        <div className="eld-rail-heading">
          <button type="button" className="eld-back" aria-label="返回单词书" onClick={back}>
            <ArrowLeft size={21} />
          </button>
          <h2>单词书</h2>
          <small>{filtered.length} 个</small>
          <select
            aria-label="切换单词"
            value={word.id}
            onChange={(event) => choose(event.target.value)}
          >
            {!words.includes(word) && <option value={word.id}>{word.source}</option>}
            {words.map((w) => (
              <option key={w.id} value={w.id}>
                {w.source}
              </option>
            ))}
          </select>
        </div>
        <label className="eld-search">
          <Search size={18} />
          <input
            type="search"
            aria-label="搜索单词"
            placeholder="搜索单词"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <nav aria-label="切换单词">
          {filtered.map((w) => {
            const active = w.id === word.id
            return (
              <button
                type="button"
                lang="en"
                key={w.id}
                ref={active ? current : undefined}
                aria-current={active ? "true" : undefined}
                onClick={() => choose(w.id)}
              >
                {w.source}
                {active && <ChevronRight size={19} />}
              </button>
            )
          })}
          {!filtered.length && <p className="eld-sub">没有符合条件的单词。</p>}
        </nav>
      </aside>
      <Entry
        context={context}
        word={word}
        refresh={refresh}
        key={[context.child.id, word.id, word.version].join("-")}
      />
    </section>
  )
}
