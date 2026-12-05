import { useState } from "react"
import { ChevronLeft } from "lucide-react"
import { Button } from "@shared/components/ui/button"
import { PageHeading } from "@shared/components/page-heading"
import { invoke, message, type Item, type PageProps, type TaskState } from "./shared"

const labels: Record<TaskState, string> = {
  queued: "排队中",
  running: "生成中",
  saving: "保存到 OSS",
  ready: "已完成",
  failed: "需重试",
  unconfigured: "待配置",
}
export function itemState(item: Item): TaskState {
  const states = item.tasks.map((t) => t.state)
  for (const state of ["saving", "running", "failed", "unconfigured", "queued"] as const)
    if (states.includes(state)) return state
  return states.length ? "ready" : "queued"
}
function taskLabel(key: string) {
  const fixed: Record<string, string> = {
    text: "学习内容",
    questions: "练习题",
    image: "场景图",
    uk: "英音",
    us: "美音",
  }
  if (fixed[key]) return fixed[key]
  const indexed = /^(image|example|turn|uk|us)-(\d+)$/.exec(key)
  if (!indexed) return key
  return (
    ({ image: "义项配图", example: "例句语音", turn: "分句语音", uk: "义项英音", us: "义项美音" }[
      indexed[1]
    ] ?? "生成项") +
    " " +
    (Number(indexed[2]) + 1)
  )
}
export function Progress({
  context,
  library,
  refresh,
  back,
  open,
  settings,
  initialBatch,
}: Pick<PageProps, "context" | "library" | "refresh"> & {
  back: () => void
  open: (item: Item) => void
  settings: () => void
  initialBatch: string
}) {
  const [filter, setFilter] = useState("")
  const [batch, setBatch] = useState(initialBatch)
  const [retrying, setRetrying] = useState<string[]>([])
  const batches = new Map<string, Item>()
  for (const item of library.items) if (item.batchId) batches.set(item.batchId, item)
  const items = library.items
    .filter((item) => (!filter || itemState(item) === filter) && (!batch || item.batchId === batch))
    .sort(
      (a, b) =>
        (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.source.localeCompare(b.source),
    )
  async function retry(item: Item, key: string) {
    const token = item.id + key
    setRetrying((prev) => [...prev, token])
    try {
      await invoke(context, "retry", { id: item.id, key })
      await refresh()
    } catch (e) {
      if (!context.signal.aborted) context.notify(message(e))
    } finally {
      setRetrying((prev) => prev.filter((v) => v !== token))
    }
  }
  return (
    <section className="eng-progress">
      <Button variant="ghost" onClick={back}>
        <ChevronLeft />
        返回
      </Button>
      <PageHeading
        title="生成进度"
        actions={
          library.canConfigure && (
            <Button variant="outline" onClick={settings}>
              模型设置
            </Button>
          )
        }
      />
      <div className="eng-filters">
        <label>
          生成状态{" "}
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">全部状态</option>
            {Object.entries(labels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {batches.size > 0 && (
          <label>
            录入批次{" "}
            <select value={batch} onChange={(e) => setBatch(e.target.value)}>
              <option value="">全部批次</option>
              {Array.from(batches)
                .sort((a, b) => (b[1].createdAt ?? "").localeCompare(a[1].createdAt ?? ""))
                .map(([id, i]) => (
                  <option key={id} value={id}>
                    {i.createdAt && new Date(i.createdAt).toLocaleString()} ·{" "}
                    {i.source.slice(0, 18)}
                  </option>
                ))}
            </select>
          </label>
        )}
      </div>
      <div className="eng-panel">
        {items.length === 0 && (
          <p className="eng-empty">
            {library.items.length
              ? "没有符合条件的条目。"
              : "录入单词或对话后，可以在这里查看进度。"}
          </p>
        )}
        {items.map((item) => (
          <details key={item.id} className="eng-progress-row">
            <summary>
              <strong>{item.source}</strong>
              <span className="eng-muted">
                {item.tasks.filter((t) => t.state === "ready").length}/{item.tasks.length} ·{" "}
                {labels[itemState(item)]}
              </span>
            </summary>
            <div className="eng-tasks">
              {item.tasks.map((task) => (
                <div key={task.key}>
                  <span>{taskLabel(task.key)}</span>
                  <span>
                    {labels[task.state]}
                    {task.detail && ` · ${task.detail}`}
                  </span>
                  {task.state === "failed" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={retrying.includes(item.id + task.key)}
                      onClick={() => void retry(item, task.key)}
                    >
                      重试
                    </Button>
                  )}
                </div>
              ))}
              <Button variant="outline" onClick={() => open(item)}>
                打开{item.kind === "word" ? "单词" : "对话"}卡
              </Button>
            </div>
          </details>
        ))}
      </div>
    </section>
  )
}
