import { useEffect, useRef, useState } from "react"
import { ChevronRight, ListFilter, Plus } from "lucide-react"
import { invoke, operationId, type Item, type PageProps } from "./shared"
import { DialogueCard } from "./dialogue-card"
import { DialogueEditor } from "./dialogue-editor"
import { DialoguePractice } from "./dialogue-practice"
import {
  Back,
  resultLabels,
  Scene,
  titleOf,
  useDialogueAudio,
  type DialogueResult,
} from "./dialogue-tools"
import "./learning-feature.css"
import "./dialogues.css"

type Round = {
  ids: string[]
  origin: string | null
  completed: { id: string; title: string; result: DialogueResult }[]
  skipped: string[]
}
type Filter = "全部" | "待练习" | "重点练习" | "已学会" | "已暂缓"
const filters: Filter[] = ["全部", "待练习", "重点练习", "已学会", "已暂缓"]

function priority(item: Item) {
  if (item.mark === "重点练习") return 0
  if (item.mark === "已学会") return 3
  return item.lastResult === "hinted" || (!item.lastResult && item.practiced > 0) ? 1 : 2
}
function reviewOrder(a: Item, b: Item) {
  return (
    priority(a) - priority(b) || (b.lastPracticedAt ?? "").localeCompare(a.lastPracticedAt ?? "")
  )
}
function matches(item: Item, filter: Filter) {
  if (filter === "全部") return true
  if (filter === "已暂缓") return item.paused
  return !item.paused && (item.mark === filter || (filter === "待练习" && item.mark === "待学习"))
}

export function Dialogues(props: PageProps) {
  return <DialogueLibrary key={props.context.child.id} {...props} />
}
function DialogueLibrary({
  context,
  library,
  refresh,
  home,
  openImport,
  openProgress,
  initialItemId,
}: PageProps) {
  const [selected, setSelected] = useState<string | null>(initialItemId ?? null)
  const [editing, setEditing] = useState(false)
  const [round, setRound] = useState<Round | null>(null)
  const [filter, setFilter] = useState<Filter>("全部")
  const [showFilters, setShowFilters] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const locked = useRef(false)
  const attempt = useRef<{ signature: string; id: string } | null>(null)
  const alive = useRef(true)
  const audio = useDialogueAudio(context)
  const dialogues = library.items.filter((i) => i.kind === "dialogue")
  const visible = dialogues.filter((i) => matches(i, filter))
  const playable = visible.filter((i) => !i.paused && i.content.turns?.length)
  const card = dialogues.find((i) => i.id === selected)
  const byId = new Map(dialogues.map((item) => [item.id, item]))
  const done = new Set([...(round?.skipped ?? []), ...(round?.completed.map((c) => c.id) ?? [])])
  const current = round?.ids
    .map((id) => byId.get(id))
    .find((i) => i && !done.has(i.id) && !i.paused && i.content.turns?.length)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(
    () => audio.stop,
    [audio.stop, current?.id, current?.version, selected, card?.version, editing, !!round],
  )

  function goCard(id: string | null) {
    if (locked.current) return
    audio.stop()
    setMessage("")
    setEditing(false)
    setRound(null)
    setSelected(id)
  }
  function start(items: Item[]) {
    if (locked.current || !items.length) return
    audio.stop()
    setMessage("")
    setRound({
      ids: [...items].sort(reviewOrder).map((i) => i.id),
      origin: selected,
      completed: [],
      skipped: [],
    })
  }
  async function mutate<T = unknown>(
    route: string,
    body: Record<string, unknown>,
    committed?: (response: T) => void,
  ) {
    if (locked.current || context.signal.aborted) return
    locked.current = true
    setBusy(true)
    setMessage("")
    try {
      const signature = JSON.stringify([route, body])
      const id = attempt.current?.signature === signature ? attempt.current.id : operationId()
      attempt.current = { signature, id }
      const response = await invoke<T>(context, route, { ...body, operationId: id })
      attempt.current = null
      if (!alive.current || context.signal.aborted) return
      committed?.(response)
      try {
        await refresh()
      } catch {
        if (alive.current) setMessage("操作已保存，列表更新失败。请刷新。")
      }
    } catch (e) {
      if (alive.current && !context.signal.aborted) {
        setMessage(e instanceof Error ? e.message : "操作失败，请重试。")
        if (route === "edit") await refresh().catch(() => {})
      }
    } finally {
      locked.current = false
      if (alive.current) setBusy(false)
    }
  }

  function variant() {
    if (!card) return
    void mutate<{ id: string }>("variant", { id: card.id }, (response) => {
      setSelected(response.id)
      context.notify("新场景已加入生成队列。")
    })
  }
  function finish(result: DialogueResult) {
    if (!current) return
    const id = current.id
    const title = titleOf(current)
    void mutate("dialogue-result", { id, result }, () => {
      audio.stop()
      setRound((r) => r && { ...r, completed: [...r.completed, { id, title, result }] })
    })
  }

  let page
  if (round && current) {
    page = (
      <DialoguePractice
        key={`${current.id}/${current.version}`}
        item={current}
        audio={audio}
        busy={busy}
        position={round.ids.indexOf(current.id) + 1}
        total={round.ids.length}
        exit={() => goCard(round.origin)}
        finish={finish}
        skip={() => {
          if (!locked.current) {
            audio.stop()
            setRound({ ...round, skipped: [...round.skipped, current.id] })
          }
        }}
      />
    )
  } else if (round) {
    page = (
      <section className="el-feature">
        <Back onClick={() => goCard(round.origin)}>{round.origin ? "对话卡" : "对话练习"}</Back>
        <h1>本轮练习完成</h1>
        <p className="el-muted">
          已记录 {round.completed.length} 张 · 跳过 {round.ids.length - round.completed.length} 张
        </p>
        <ul className="eld-results">
          {round.completed.map((c) => (
            <li key={c.id}>
              <span lang="en">{c.title}</span>
              <span>{resultLabels[c.result]}</span>
            </li>
          ))}
        </ul>
        <button className="el-primary" disabled={busy} onClick={() => goCard(round.origin)}>
          完成
        </button>
      </section>
    )
  } else if (card && editing) {
    page = (
      <DialogueEditor
        item={card}
        busy={busy}
        close={() => goCard(card.id)}
        save={(body) => void mutate("edit", body, () => setEditing(false))}
      />
    )
  } else if (card) {
    page = (
      <DialogueCard
        key={card.id}
        item={card}
        busy={busy}
        audio={audio}
        back={() => goCard(null)}
        practice={() => start([card])}
        edit={() => {
          audio.stop()
          setEditing(true)
        }}
        variant={variant}
        mutate={mutate}
      />
    )
  } else {
    page = (
      <section className="el-feature">
        <Back onClick={home}>英语学习</Back>
        <div className="el-heading">
          <h1>对话练习</h1>
          <div className="el-actions">
            <button
              className="el-primary"
              disabled={!playable.length || busy}
              onClick={() => start(playable)}
            >
              开始练习
            </button>
            <button className="el-link" onClick={() => openImport("dialogue")}>
              <Plus size={17} />
              录入
            </button>
            <button
              className="el-link"
              aria-expanded={showFilters}
              onClick={() => setShowFilters(!showFilters)}
            >
              <ListFilter size={17} />
              {filter === "全部" ? "筛选" : filter}
            </button>
          </div>
        </div>
        {showFilters && (
          <div className="el-tabbar eld-filters" aria-label="筛选对话">
            {filters.map((f) => (
              <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {f}
              </button>
            ))}
          </div>
        )}
        {visible.length ? (
          <ul className="eld-list">
            {visible.map((item) => (
              <li key={item.id}>
                <button className="eld-row" onClick={() => goCard(item.id)}>
                  <Scene item={item} thumbnail />
                  <span className="eld-row-copy">
                    <strong lang="en">{titleOf(item)}</strong>
                    <small>
                      {item.paused ? "已暂缓" : item.mark === "待学习" ? "待练习" : item.mark}
                    </small>
                  </span>
                  <ChevronRight size={19} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="eld-empty">
            {dialogues.length
              ? "没有符合筛选条件的对话卡。"
              : "还没有对话卡。录入一句课文或一段对话，即可开始准备。"}
          </p>
        )}
        {!!visible.length && !playable.length && visible.some((i) => !i.paused) && (
          <button className="el-link" onClick={openProgress}>
            查看生成进度
          </button>
        )}
      </section>
    )
  }
  return (
    <>
      {message && (
        <div role="alert" className="el-feature el-error">
          {message}{" "}
          <button
            className="el-link"
            disabled={busy}
            onClick={() => {
              void refresh()
                .then(() => setMessage(""))
                .catch(() => setMessage("刷新失败，请重试。"))
            }}
          >
            刷新
          </button>
        </div>
      )}
      {page}
    </>
  )
}
