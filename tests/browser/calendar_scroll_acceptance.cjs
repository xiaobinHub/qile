const assert = require("node:assert/strict")
const { scrollMonthToDate } = require("./calendar_actions.cjs")

// Run with the February fixture: there are tasks in February but none in January.
async function exerciseCalendarScroll(page, { ios = false } = {}) {
  const calendar = page.locator("#monthCalendar")
  const fastSwipe = 2700
  const visible = () =>
    calendar.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const cell = document
        .elementFromPoint(rect.left + 24, rect.top + 120)
        .closest("[data-cell-day]")
      const days = el.querySelectorAll("[data-cell-day]")
      return {
        date: cell.dataset.cellDay,
        offset: cell.getBoundingClientRect().top - rect.top,
        first: days[0].dataset.cellDay,
        last: days[days.length - 1].dataset.cellDay,
        count: days.length,
      }
    })
  const initial = await visible()
  const header = page.locator(".weekday-row")
  const headerTop = (await header.boundingBox()).y
  const room = () =>
    calendar.evaluate((el) => ({
      top: el.scrollTop,
      bottom: el.scrollHeight - el.scrollTop - el.clientHeight,
      height: el.clientHeight,
    }))
  const initialRoom = await room()
  assert.ok(
    initialRoom.top > initialRoom.height,
    "A full portrait drag fits above the visible week",
  )
  assert.ok(initialRoom.bottom > initialRoom.height, "A full drag fits below the visible week")
  if (ios) {
    assert.equal(
      await calendar.evaluate((el) => getComputedStyle(el).scrollSnapType),
      "none",
      "Scroll snap cuts the iPad's native momentum short",
    )
    assert.ok(
      Math.min(initialRoom.top, initialRoom.bottom) >= fastSwipe,
      "A fast portrait swipe and its momentum fit in both directions",
    )
  }
  assert.equal(
    await calendar.evaluate((el) => getComputedStyle(el).overscrollBehaviorY),
    "none",
    "Disable the iPad rubber band that pulls the sticky weekdays off the toolbar",
  )
  await calendar.evaluate((el) => {
    const monday = el.querySelector('[data-cell-day="2027-01-25"]')
    el.scrollTop += monday.getBoundingClientRect().top - el.getBoundingClientRect().top - 63
  })
  await page.waitForTimeout(400)
  const short = await visible()
  assert.equal(short.date, "2027-01-25")
  assert.ok(Math.abs(short.offset - 63) <= 1, "A short drag can stop between week boundaries")
  assert.equal(short.first, initial.first, "A one-week scroll does not rebuild the grid")
  await calendar.evaluate((el) => {
    const monday = el.querySelector('[data-cell-day="2027-01-04"]')
    el.scrollTop += monday.getBoundingClientRect().top - el.getBoundingClientRect().top - 70
  })
  await page.waitForTimeout(400)
  const january = await visible()
  assert.equal(january.date, "2027-01-04")
  assert.equal(await calendar.locator('[data-cell-day^="2027-01"] .month-task').count(), 0)

  // A native flick starting on an empty month must settle within the weeks
  // that were already available when the finger touched the screen.
  if (!ios && page.context().browser().browserType().name() === "chromium") {
    const box = await calendar.boundingBox()
    const cdp = await page.context().newCDPSession(page)
    await calendar.evaluate((el) => {
      const first = el.querySelector("[data-cell-day]")
      const tail = []
      el.addEventListener(
        "touchend",
        () => {
          tail.push(el.scrollTop)
          const record = () => {
            if (first.isConnected && el.scrollTop !== tail.at(-1)) tail.push(el.scrollTop)
          }
          el.addEventListener("scroll", record)
          el.addEventListener("scrollend", () => el.removeEventListener("scroll", record), {
            once: true,
          })
        },
        { once: true },
      )
      window.calendarFlickTail = tail
    })
    const send = (type, fraction) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints:
          type === "touchEnd"
            ? []
            : [{ x: box.x + box.width / 2, y: box.y + box.height * fraction }],
      })
    try {
      await send("touchStart", 0.18)
      for (const fraction of [0.4, 0.62, 0.86]) await send("touchMove", fraction)
      await send("touchEnd")
    } finally {
      await cdp.detach()
    }
    await page.waitForTimeout(1300)
    const after = await visible()
    const weeks = (Date.parse(january.date) - Date.parse(after.date)) / (7 * 86400000)
    assert.ok(weeks > 0 && weeks <= 10, `One flick moved ${weeks} weeks`)
    const tail = await page.evaluate(() => window.calendarFlickTail)
    assert.ok(tail.length >= 4, "Momentum should continue for several frames after release")
    assert.ok(Math.abs(tail.at(-1) - tail.at(-2)) < 10, "The flick slows down before stopping")
    await page.waitForTimeout(300)
    assert.equal((await visible()).date, after.date, "No further movement after momentum stops")
  }

  // Touch down again before the previous momentum finishes. Start on the
  // weekdays and exercise both the scrollend path and the first-move fallback.
  for (const [direction, event] of [
    [-1, "touchmove"],
    [-1, "scrollend"],
    [1, "touchmove"],
  ]) {
    const interrupted = await calendar.evaluate((el, direction) => {
      const header = el.querySelector(".weekday-row")
      const send = (name) => header.dispatchEvent(new Event(name, { bubbles: true }))
      send("touchstart")
      el.scrollTop = direction < 0 ? 65 : el.scrollHeight - el.clientHeight - 65
      send("touchend")
      send("touchstart")
      const top = el.getBoundingClientRect().top
      const row = document
        .elementFromPoint(el.getBoundingClientRect().left + 24, top + 120)
        .closest("[data-cell-day]")
      return {
        date: row.dataset.cellDay,
        offset: row.getBoundingClientRect().top - top,
        first: el.querySelector("[data-cell-day]").dataset.cellDay,
      }
    }, direction)
    await (event === "touchmove" ? header : calendar).dispatchEvent(event)
    await page.waitForFunction(
      (first) => document.querySelector("[data-cell-day]").dataset.cellDay !== first,
      interrupted.first,
    )
    const next = await visible()
    assert.equal(next.date, interrupted.date)
    assert.ok(Math.abs(next.offset - interrupted.offset) <= 1)
    const before = await room()
    const distance = direction * (ios ? fastSwipe : before.height)
    await calendar.evaluate((el, distance) => el.scrollBy(0, distance), distance)
    const after = await room()
    assert.ok(
      Math.abs(after.top - before.top - distance) <= 1,
      "The next pull must travel its full distance without sticking at the old edge",
    )
    assert.equal((await header.boundingBox()).y, headerTop)
    assert.equal((await visible()).first, next.first, "Only one update per interrupted gesture")
    await header.dispatchEvent("touchend")
    await page.waitForFunction(
      (first) => document.querySelector("[data-cell-day]").dataset.cellDay !== first,
      next.first,
    )
  }

  // A stream of edge updates in one gesture must not keep adding more months.
  // Hold the finger still at the edge, then release and check the same visible week.
  for (const direction of [-1, -1, 1]) {
    const start = await visible()
    await calendar.evaluate(async (el, direction) => {
      el.dispatchEvent(new Event("touchstart", { bubbles: true }))
      for (let n = 0; n < 28; n++) {
        el.scrollBy(0, direction * 180)
        await new Promise(requestAnimationFrame)
      }
    }, direction)
    await page.waitForTimeout(300)
    const edge = await visible()
    assert.equal(edge.first, start.first, "No earlier months inserted while touching")
    assert.equal(edge.last, start.last, "No later months inserted while touching")
    await calendar.dispatchEvent("touchend")
    if (ios) {
      // Safari can continue an earlier fling at the edge without dispatching
      // a new touchstart. A brief pause must not shift the grid underneath it.
      await page.waitForTimeout(250)
      assert.equal((await visible()).first, start.first, "Wait for the native swipe to settle")
      await calendar.dispatchEvent("scrollend")
    }
    await page.waitForFunction(
      (first) => document.querySelector("[data-cell-day]").dataset.cellDay !== first,
      start.first,
    )
    const settled = await visible()
    assert.equal(settled.date, edge.date)
    assert.ok(Math.abs(settled.offset - edge.offset) <= 1, "The week stays at its original offset")
    assert.equal(settled.count, initial.count, "Touch scrolling keeps a fixed set of weeks")
    assert.ok(settled.count <= (ios ? 48 : 28) * 7)
    assert.ok(direction < 0 ? settled.first < start.first : settled.last > start.last)
  }

  await page.locator("#todayBtn").click()
  await page.waitForFunction(
    () => document.querySelector("#calendarTitle").textContent === "2027年2月",
  )
  assert.equal((await visible()).date, "2027-02-01")
  for (const [date, title] of [
    ["2027-01-04", "2027年1月"],
    ["2026-12-07", "2026年12月"],
    ["2026-11-02", "2026年11月"],
  ]) {
    await scrollMonthToDate(page, date)
    await page.waitForFunction(
      (text) => document.querySelector("#calendarTitle").textContent === text,
      title,
    )
  }
  await page.locator("#todayBtn").click()
  assert.equal((await visible()).date, "2027-02-01")
}

module.exports = { exerciseCalendarScroll }
