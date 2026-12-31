import { useMemo, useState, type CSSProperties } from "react"
import { BookOpen } from "lucide-react"
import { NativeSelect } from "../ui"
import { useReading } from "./shared"
import { YearPager } from "./year-pager"
import { type Totals, dateLabel, totalLabel, totals, today } from "./model"

function OverviewRow({ label, value }: { label: string; value: Totals }) {
  const [precise, setPrecise] = useState(false)
  const words = totalLabel(value, !precise)
  const missing = value.missing > 0 && value.missing < value.count
  const detail = [
    label,
    value.count + " 本",
    totalLabel(value),
    missing && value.missing + " 本待补",
  ]
    .filter(Boolean)
    .join(" · ")
  const [amount, unit] = words.split(" ")
  return (
    <button
      type="button"
      className="zrd-stat"
      onClick={() => setPrecise(!precise)}
      title={detail}
      aria-label={detail}
      aria-pressed={precise}
    >
      <span>{label}</span>
      <span>
        <b>{value.count.toLocaleString("zh-CN")}</b> 本
      </span>
      <span>
        {unit ? (
          <>
            <b>{amount}</b> {unit}
          </>
        ) : (
          words
        )}
        {missing && <small>{value.missing} 本待补</small>}
      </span>
    </button>
  )
}

// The two independent scales share a baseline and grid lines. Book ticks stay integral.
function chartScale(values: Totals[]) {
  const count = Math.max(...values.map((v) => v.count))
  const words = Math.max(...values.map((v) => v.words))
  const steps = count <= 4 ? 4 : count <= 7 ? count : 5
  const bookStep = Math.max(1, Math.ceil(count / steps))
  const unit = !words || words >= 10000 ? 10000 : 1
  const raw = (words || steps * unit) / steps
  const power = 10 ** Math.max(0, Math.floor(Math.log10(raw)))
  const wordStep = Math.ceil(raw / power) * power
  return { steps, bookStep, wordStep, unit }
}

function MonthlyChart({
  values,
  year,
  current,
  month,
  choose,
}: {
  values: Totals[]
  year: string
  current: string
  month: string
  choose: (value: string) => void
}) {
  const { steps, bookStep, wordStep, unit } = chartScale(values)
  const hasBooks = values.some((v) => v.count)
  const wordLabels = values.map(({ words }) => {
    if (!words) return ""
    // Match the left axis without rounding a small, nonzero month down to zero.
    if (unit === 1 || words < 100) return String(words / unit)
    return String(Math.round(words / 100) / 100)
  })
  const ticks = Array.from({ length: steps + 1 }, (_, i) => steps - i)
  const scaleLabels = ticks.map((t) => String((t * wordStep) / unit))
  return (
    <div
      className="zrd-plot"
      data-wide-values={wordLabels.some((label) => label.length > 4) || undefined}
      style={
        { "--axis-width": Math.max(3, ...scaleLabels.map((t) => t.length)) + "ch" } as CSSProperties
      }
    >
      <div aria-hidden="true" className="zrd-units">
        <span>{unit === 1 ? "字" : "万字"}</span>
        <span>本</span>
      </div>
      <div className="zrd-gridlines" aria-hidden="true">
        {ticks.map((n, i) => (
          <div key={n}>
            <span>{scaleLabels[i]}</span>
            <i />
            <span>{n * bookStep}</span>
          </div>
        ))}
      </div>
      <div className="zrd-chart" role="group" aria-label={year + " 年每月阅读量"}>
        {values.map((value, i) => {
          const date = year + "-" + String(i + 1).padStart(2, "0")
          const future = date > current
          const desc = [
            value.count + " 本",
            totalLabel(value),
            value.missing && value.missing < value.count && value.missing + " 本待补",
          ]
            .filter(Boolean)
            .join(" · ")
          return (
            <button
              key={date}
              type="button"
              disabled={future || !hasBooks}
              aria-pressed={date === month}
              aria-label={dateLabel(date) + (future ? "" : " · " + desc)}
              onClick={() => choose(date === month ? "" : date)}
            >
              <span className="zrd-bars" aria-hidden="true">
                <i
                  className="zrd-word-bar"
                  style={{ height: (100 * value.words) / (wordStep * steps) + "%" }}
                >
                  {wordLabels[i] && <span className="zrd-bar-value">{wordLabels[i]}</span>}
                </i>
                <i
                  className="zrd-book-bar"
                  style={{ height: (100 * value.count) / (bookStep * steps) + "%" }}
                >
                  {value.count > 0 && (
                    <span
                      className="zrd-bar-value"
                      data-multiple-digits={value.count > 9 || undefined}
                    >
                      {value.count}
                    </span>
                  )}
                </i>
              </span>
              <span className="zrd-month-label">
                {i + 1}
                <span>月</span>
              </span>
              {!future && (
                <span aria-hidden="true" className="zrd-tip">
                  {i + 1} 月 · {desc}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {!hasBooks && <span className="zrd-no-months">这一年还没有阅读记录</span>}
    </div>
  )
}

export function Report({ month, choose }: { month: string; choose: (month: string) => void }) {
  const { books } = useReading()
  const current = today().slice(0, 7)
  const thisYear = current.slice(0, 4)
  const [selectedYear, setSelectedYear] = useState("")
  const year = month.slice(0, 4) || selectedYear || thisYear
  const { overview, monthly } = useMemo(() => {
    const monthly = new Map<string, Totals[]>()
    function monthsFor(y: string) {
      if (!monthly.has(y))
        monthly.set(
          y,
          Array.from({ length: 12 }, () => totals([])),
        )
      return monthly.get(y)!
    }
    monthsFor(thisYear)
    const thisMonth = totals([])
    const annual = totals([])
    const all = totals([])
    for (const book of books) {
      const y = book.date.slice(0, 4)
      const groups = [all, monthsFor(y)[Number(book.date.slice(5, 7)) - 1]]
      if (book.date.startsWith(current)) groups.push(thisMonth)
      if (y === thisYear) groups.push(annual)
      for (const group of groups) {
        group.count++
        group.words += book.words ?? 0
        if (!book.words) group.missing++
      }
    }
    return { overview: { 本月: thisMonth, 今年: annual, 累计: all }, monthly }
  }, [books, current, thisYear])
  // Keep the displayed year available if its last book was just removed.
  const yearOptions = [...new Set([...monthly.keys(), year])].sort()
  function selectYear(next: string) {
    if (next === year) return
    setSelectedYear(next)
    if (month) choose("")
  }
  return (
    <div className="zrd-report">
      <section className="zrd-overview" aria-label="阅读概览">
        <h2>
          <BookOpen aria-hidden="true" />
          阅读概览
        </h2>
        {Object.entries(overview).map(([label, value]) => (
          <OverviewRow key={label} label={label} value={value} />
        ))}
      </section>
      <section className="zrd-monthly" aria-label="每月阅读量">
        <header>
          <h2>每月阅读量</h2>
          <div className="zrd-legend">
            <span>
              <i className="zrd-word-bar" />
              字数
            </span>
            <span>
              <i className="zrd-book-bar" />
              本数
            </span>
          </div>
          <label className="zrd-year">
            <NativeSelect
              aria-label="报告年份"
              value={year}
              onChange={(e) => selectYear(e.target.value)}
            >
              {[...yearOptions].reverse().map((y) => (
                <option key={y} value={y}>
                  {y} 年
                </option>
              ))}
            </NativeSelect>
          </label>
        </header>
        <YearPager years={yearOptions} year={year} select={selectYear}>
          {(y) => (
            <MonthlyChart
              values={monthly.get(y) ?? Array.from({ length: 12 }, () => totals([]))}
              year={y}
              current={current}
              month={month}
              choose={(v) => {
                setSelectedYear(y)
                choose(v)
              }}
            />
          )}
        </YearPager>
      </section>
    </div>
  )
}
