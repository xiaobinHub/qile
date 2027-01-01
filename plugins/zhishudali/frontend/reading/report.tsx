import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { BookOpen } from "lucide-react"
import { NativeSelect } from "../ui"
import { Cover, useReading } from "./shared"
import { YearPager } from "./year-pager"
import { type Book, type Totals, dateLabel, totalLabel, totals, today } from "./model"

function OverviewRow({ label, value, covers }: { label: string; value: Totals; covers?: Book[] }) {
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
      data-current={!!covers || undefined}
      onClick={() => setPrecise(!precise)}
      title={detail}
      aria-label={detail}
      aria-pressed={precise}
    >
      <span className="zrd-stat-label">
        {covers ? (
          <>
            <BookOpen aria-hidden="true" />
            本月<span>阅读</span>
          </>
        ) : (
          label
        )}
      </span>
      <span className="zrd-stat-count">
        <b>{value.count.toLocaleString("zh-CN")}</b> 本
      </span>
      <span className="zrd-stat-words">
        {unit ? (
          <>
            <b>{amount}</b> <span>{unit}</span>
          </>
        ) : (
          words
        )}
        {missing && <small>{value.missing} 本待补</small>}
      </span>
      {!!covers?.length && (
        <span className="zrd-collection" aria-hidden="true">
          {covers.map((book) => (
            <Cover key={book.id} book={book} decorative />
          ))}
        </span>
      )}
    </button>
  )
}

// A page is named by its ending year. All pages end in the same month as today.
function reportPeriod(year: string, endMonth: number) {
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = ((endMonth + i) % 12) + 1
    const y = month > endMonth ? Number(year) - 1 : Number(year)
    const date = String(y).padStart(4, "0") + "-" + String(month).padStart(2, "0")
    return { date, ...totals([]) }
  })
  const start = months[0].date
  const end = months[11].date
  return {
    months,
    label: start.replace("-", ".") + " – " + end.replace("-", "."),
    description: dateLabel(start) + "至" + dateLabel(end),
  }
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

// Measure the actual text (including the user's font scaling). Place high-priority
// months first, then omit only labels that cannot fit without obscuring another mark.
function positionLabels(chart: HTMLElement) {
  if (!chart.clientWidth) return
  const bounds = chart.getBoundingClientRect()
  const plotTop = chart.parentElement!.getBoundingClientRect().top
  // A little of the gap before the scale is available to the two outer labels.
  const leftLimit = bounds.left - 4
  const rightLimit = bounds.right + 4
  const labels = Array.from(chart.querySelectorAll<HTMLElement>(".zrd-book-value, .zrd-word-value"))
  const taken = Array.from(chart.querySelectorAll(".zrd-word-point, .zrd-book-bar"), (el) =>
    el.getBoundingClientRect(),
  )
  const slots = labels.map((label) => {
    const series = label.parentElement!
    const button = series.parentElement!
    const word = label.classList.contains("zrd-word-value")
    const rect = series.getBoundingClientRect()
    const bar = series.querySelector(".zrd-book-bar")!.getBoundingClientRect()
    const point = series.querySelector(".zrd-word-point")?.getBoundingClientRect()
    const peak = word && point ? point.top + point.height / 2 : bar.top
    const top = Math.min(bar.top, point?.top ?? bar.top)
    const priority =
      button.getAttribute("aria-pressed") === "true"
        ? 3
        : button.hasAttribute("data-current")
          ? 2
          : 0
    return {
      label,
      word,
      bar,
      peak,
      top,
      priority,
      rect,
      width: label.offsetWidth,
      height: label.offsetHeight,
    }
  })
  for (const word of [true, false]) {
    const series = slots.filter((s) => s.word === word)
    const peak = Math.min(...series.map((s) => s.peak))
    for (const slot of series) {
      if (!slot.priority && slot.peak === peak) slot.priority = 1
    }
  }
  slots.sort(
    (a, b) => b.priority - a.priority || Number(a.word) - Number(b.word) || a.peak - b.peak,
  )
  for (const { label, word, bar, peak, top: markTop, rect, width, height } of slots) {
    const center = rect.left + rect.width / 2
    const x = word
      ? Math.max(leftLimit + width / 2, Math.min(center, rightLimit - width / 2))
      : center
    const above = [x, peak - height - (word ? 6 : 2)]
    const side = [bar.left - width / 2 - 2, peak - height - 2]
    const candidates = word
      ? [above, side, [x, markTop - height * 2 - 5], [x, peak + 6], [x, rect.top - height * 2 - 5]]
      : [above, [x, markTop - height - 2]]
    const place = candidates.find(([cx, top]) => {
      const left = cx - width / 2
      const right = cx + width / 2
      return (
        // Do not move a label far from its point just to clear a tall column.
        (peak - top <= 3 * height || peak - markTop <= height) &&
        left >= leftLimit &&
        right <= rightLimit &&
        top >= plotTop &&
        top + height <= rect.bottom &&
        !taken.some(
          (r) =>
            left < r.right + 1 &&
            right > r.left - 1 &&
            top < r.bottom + 1 &&
            top + height > r.top - 1,
        )
      )
    })
    label.style.visibility = place ? "visible" : "hidden"
    if (!place) continue
    const [cx, top] = place
    taken.push(new DOMRect(cx - width / 2, top, width, height))
    label.style.left = cx === center ? "50%" : `${cx - rect.left}px`
    label.style.top = `${top - rect.top}px`
  }
}

function MonthlyChart({
  period,
  month,
  current,
  choose,
}: {
  period: ReturnType<typeof reportPeriod>
  month: string
  current: string
  choose: (value: string) => void
}) {
  const values = period.months
  const chart = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = chart.current!
    const position = () => positionLabels(el)
    position()
    const observer = new ResizeObserver(position)
    observer.observe(el)
    for (const label of el.querySelectorAll(".zrd-word-value, .zrd-book-value"))
      observer.observe(label)
    return () => observer.disconnect()
  }, [values, month, current])
  const { steps, bookStep, wordStep, unit } = chartScale(values)
  const hasBooks = values.some((v) => v.count)
  const points = values.map(({ count, words, missing }) => {
    const bookLevel = (100 * count) / (bookStep * steps)
    const wordLevel = (100 * words) / (wordStep * steps)
    // Match the left axis without rounding a small, nonzero month down to zero.
    const wordLabel = String(
      unit === 1 || words < 100 ? words / unit : Math.round(words / 100) / 100,
    )
    return { bookLevel, wordLevel, wordLabel, known: !count || missing < count }
  })
  // Each month spans two SVG units, with its point centered over its bar.
  // Empty months are zero. A month with only unknown word counts breaks the line.
  const path = points
    .map(({ wordLevel, known }, i) => {
      if (!known) return ""
      return (points[i - 1]?.known ? "L" : "M") + (2 * i + 1) + " " + (100 - wordLevel)
    })
    .join(" ")
  const ticks = Array.from({ length: steps + 1 }, (_, i) => steps - i)
  const scaleLabels = ticks.map((t) => String((t * wordStep) / unit))
  return (
    <div
      className="zrd-plot"
      data-stacked={points.some((p) => p.bookLevel >= 85 && p.wordLevel >= 75) || undefined}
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
      <div
        ref={chart}
        className="zrd-chart"
        role="group"
        aria-label={period.description + "每月阅读量"}
      >
        {values.map((value, i) => {
          const { date } = value
          const { bookLevel, wordLevel, wordLabel } = points[i]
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
              disabled={!hasBooks}
              data-current={date === current || undefined}
              aria-pressed={date === month}
              aria-label={dateLabel(date) + " · " + desc}
              onClick={() => choose(date === month ? "" : date)}
            >
              <span
                className="zrd-series"
                aria-hidden="true"
                style={
                  {
                    "--books": bookLevel + "%",
                    "--words": wordLevel + "%",
                  } as CSSProperties
                }
              >
                {value.count > 0 && <i className="zrd-book-bar" />}
                {value.words > 0 && (
                  <>
                    <i className="zrd-word-point" />
                    <span className="zrd-word-value">{wordLabel}</span>
                  </>
                )}
                {value.count > 0 && <span className="zrd-book-value">{value.count}</span>}
              </span>
              <span className="zrd-month-label">
                {Number(date.slice(5))}
                <span>月</span>
                {date.endsWith("-01") && <small>{date.slice(0, 4)}</small>}
              </span>
              <span aria-hidden="true" className="zrd-tip">
                {dateLabel(date)} · {desc}
              </span>
            </button>
          )
        })}
        {values.some((v) => v.words) && (
          <svg
            aria-hidden="true"
            className="zrd-word-line"
            viewBox={`0 0 ${values.length * 2} 100`}
            preserveAspectRatio="none"
          >
            <path d={path} vectorEffect="non-scaling-stroke" />
          </svg>
        )}
      </div>
      {!hasBooks && <span className="zrd-no-months">这段时间还没有阅读记录</span>}
    </div>
  )
}

export function Report({ month, choose }: { month: string; choose: (month: string) => void }) {
  const { books } = useReading()
  const current = today().slice(0, 7)
  const thisYear = current.slice(0, 4)
  const endMonth = Number(current.slice(5))
  const [selectedYear, setSelectedYear] = useState("")
  const year = selectedYear || thisYear
  const { overview, periods, covers } = useMemo(() => {
    const periods = new Map<string, ReturnType<typeof reportPeriod>>()
    function periodFor(y: string) {
      if (!periods.has(y)) periods.set(y, reportPeriod(y, endMonth))
      return periods.get(y)!
    }
    const latest = periodFor(thisYear)
    const annual = totals([])
    const all = totals([])
    const covers: Book[] = []
    for (const book of books) {
      if (covers.length < 3 && book.cover && book.date.startsWith(current)) covers.push(book)
      const y = book.date.slice(0, 4)
      const m = Number(book.date.slice(5, 7))
      const period = periodFor(m > endMonth ? String(Number(y) + 1).padStart(4, "0") : y)
      const groups = [all, period.months[(m - endMonth + 11) % 12]]
      if (y === thisYear) groups.push(annual)
      for (const group of groups) {
        group.count++
        group.words += book.words ?? 0
        if (!book.words) group.missing++
      }
    }
    return { overview: { 本月: latest.months[11], 今年: annual, 累计: all }, periods, covers }
  }, [current, endMonth, books, thisYear])
  // Retain the current page when deleting its last book.
  const yearOptions = [...new Set([...periods.keys(), year])].sort()
  const getPeriod = (y: string) => periods.get(y) ?? reportPeriod(y, endMonth)
  function selectYear(next: string) {
    if (next === year) return
    setSelectedYear(next === thisYear ? "" : next)
    if (month) choose("")
  }
  return (
    <div className="zrd-report">
      <section className="zrd-overview" aria-label="阅读概览">
        {Object.entries(overview).map(([label, value]) => (
          <OverviewRow
            key={label}
            label={label}
            value={value}
            covers={label === "本月" ? covers : undefined}
          />
        ))}
      </section>
      <section className="zrd-monthly" aria-label="每月阅读量">
        <header>
          <h2>每月阅读量</h2>
          {yearOptions.length > 1 ? (
            <label className="zrd-period">
              <NativeSelect
                aria-label="报告时段"
                value={year}
                onChange={(e) => selectYear(e.target.value)}
              >
                {[...yearOptions].reverse().map((y) => (
                  <option key={y} value={y}>
                    {getPeriod(y).label}
                  </option>
                ))}
              </NativeSelect>
            </label>
          ) : (
            <span className="zrd-period">{getPeriod(year).label}</span>
          )}
          <div className="zrd-legend">
            <span>
              <i className="zrd-bar-key" aria-hidden="true" />
              本数
            </span>
            <span>
              <i className="zrd-line-key" aria-hidden="true" />
              字数
            </span>
          </div>
        </header>
        <YearPager years={yearOptions} year={year} select={selectYear}>
          {(y) => (
            <MonthlyChart period={getPeriod(y)} month={month} current={current} choose={choose} />
          )}
        </YearPager>
      </section>
    </div>
  )
}
