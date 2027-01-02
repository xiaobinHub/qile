const assert = require("node:assert/strict")
const path = require("node:path")
const { openCalendarWeek } = require("./calendar_actions.cjs")
const { exerciseCalendarScroll } = require("./calendar_scroll_acceptance.cjs")

// Add example tasks to this page's GET response only. Never save generated tasks.
async function calendarFixture(route) {
  const response = await route.fetch()
  const body = await response.json()
  const categories = body.data.categories.filter((c) => c.active)
  const entries = [
    ["02-01", "07:30", "晨间阅读", 0],
    ["02-02", "16:00", "户外运动", 1],
    ["02-03", "07:30", "晨间阅读", 0],
    ["02-05", "18:00", "数学练习", 2],
    ["02-06", "10:00", "写春联", 3],
    ["02-08", "07:30", "晨间阅读", 0],
    ["02-08", "18:00", "数学练习", 2],
    ["02-09", "15:00", "钢琴练习", 1],
    ["02-10", "07:30", "晨间阅读", 0],
    ["02-11", "19:30", "亲子阅读", 3],
    ["02-12", "16:00", "户外运动", 1],
    ["02-14", "07:30", "晨间阅读", 0],
    ["02-14", "18:00", "数学练习", 2],
    ["02-18", "18:00", "数学练习", 2],
    ["02-23", "15:00", "钢琴练习", 1],
    ["10-01", "10:00", "亲子阅读", 3],
  ]
  const series = entries.map(([date, startTime, title, type], index) => ({
    id: "holiday-" + index,
    startDate: "2027-" + date,
    startTime,
    title,
    endTime: String(Number(startTime.slice(0, 2)) + 1).padStart(2, "0") + startTime.slice(2),
    categoryId: categories[type % categories.length].id,
    recurrence: null,
    note: "",
    points: 5,
  }))
  body.data = { ...body.data, series, exceptions: [], completions: [] }
  await route.fulfill({ response, json: body })
}

async function exerciseCalendarHolidays({ browser, dad, origin, firstId, out, axe, stage }) {
  stage("national holidays, ordinary weekends, makeup days and calendar actions")
  const storageState = await dad.context().storageState()
  for (const [width, height] of [
    [1440, 900],
    [1024, 1366],
    [820, 1180],
    [390, 844],
    [360, 740],
    [320, 700],
  ]) {
    const ios = width === 1024
    const touch = ios || width < 1000
    const context = await browser.newContext({
      storageState,
      viewport: { width, height },
      timezoneId: "Asia/Shanghai",
      isMobile: touch,
      hasTouch: touch,
    })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(7000)
      if (ios) {
        // Desktop Playwright lacks this iOS capability. Exercise the layout
        // here and measure actual inertial scrolling in iPad Safari.
        await page.addInitScript(() => {
          const supports = CSS.supports.bind(CSS)
          CSS.supports = (...args) =>
            (args[0] === "-webkit-touch-callout" && args[1] === "none") || supports(...args)
        })
      }
      const errors = []
      page.on("pageerror", (e) => errors.push(e.message))
      page.on("console", (msg) => {
        if (["error", "warning"].includes(msg.type()))
          console.log("Calendar console", msg.type(), msg.text())
      })
      await page.route(origin + "/api/children/" + firstId + "/data", calendarFixture)
      await page.clock.setFixedTime(new Date("2027-02-03T12:00:00+08:00"))
      await page.goto(origin + "/children/" + firstId)
      await page.locator("#monthCalendar").waitFor()
      assert.equal(new URL(page.url()).pathname, "/children/" + firstId)
      assert.match(await page.title(), /成长/)
      assert.equal(await page.locator("vite-error-overlay").count(), 0)
      const day = (date) => page.locator('.day-open[data-day="' + date + '"]')
      const header = (date) => page.locator('[data-week-day="' + date + '"]')
      const badge = ".calendar-day-badge"
      const shot = (mode) =>
        page.screenshot({ path: path.join(out, "holiday-" + mode + "-" + width + ".png") })
      const checkToolbar = async () => {
        const toolbar = page.locator(".calendar-toolbar")
        const today = toolbar.getByRole("button", { name: "今天", exact: true })
        assert.equal(await toolbar.locator("#prevPeriod, #nextPeriod").count(), 0)
        const box = await today.boundingBox()
        assert.ok(Math.round(box.width) >= 72 && Math.round(box.height) >= (touch ? 44 : 36))
        const title = await toolbar.locator("#calendarTitle").boundingBox()
        const views = await toolbar.locator('[data-slot="toggle-group"]').boundingBox()
        assert.ok(views.x + views.width <= box.x, "Month and week stay to the left of Today")
        if (width >= 480) {
          assert.ok(title.x + title.width <= views.x + 1, "The title fits before the view switch")
          assert.ok(Math.abs(views.y - box.y) <= 1, "The view switch lines up with Today")
        }
        assert.ok(title.x + title.width <= box.x + 1, "The title must fit before Today")
        assert.ok(box.x + box.width <= width, "Today stays on screen")
      }
      assert.deepEqual(
        await page.locator('.day-open[data-day^="2027-02"] ' + badge).allTextContents(),
        [..."假假假假休休休休休班"],
      )
      for (const [date, label, text] of [
        ["2027-01-01", "假", "元旦法定假日"],
        ["2027-01-31", "班", "春节补班"],
        ["2027-02-06", "假", "春节法定假日"],
        ["2027-02-13", "休", "春节连休"],
        ["2027-02-14", "班", "春节补班"],
      ]) {
        assert.equal(await day(date).locator(badge).textContent(), label)
        assert.equal(await day(date).getAttribute("title"), text)
        assert.ok((await day(date).getAttribute("aria-label")).includes(text))
      }
      for (const date of ["2027-02-20", "2027-02-21", "2027-02-14"]) {
        const normal = date !== "2027-02-14"
        const color = await day(date).evaluate(
          (el) => getComputedStyle(el.closest(".month-cell")).backgroundColor,
        )
        assert.equal(color === "rgb(248, 250, 252)", normal, date)
        if (normal) assert.equal(await day(date).getAttribute("title"), null)
      }
      assert.equal(await page.locator("#calendarTitle").innerText(), "2027年2月")
      await checkToolbar()
      await shot("month")
      if (!touch) await axe(page, "holiday-month")
      if (ios || width === 820) {
        stage(
          ios
            ? "iOS calendar leaves room for native momentum without scroll snap"
            : "Touch scrolling across empty months retains the visible week",
        )
        await exerciseCalendarScroll(page, { ios })
      }
      const mark = await day("2027-02-14").locator(badge).boundingBox()
      assert.ok(mark)
      if (touch) await page.touchscreen.tap(mark.x + mark.width / 2, mark.y + mark.height / 2)
      else await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2)
      const closeNewTask = async () => {
        assert.equal((await page.locator("#taskDate").innerText()).trim(), "2027-02-14")
        await page.keyboard.press("Escape")
        await page.locator("#taskDialog").waitFor({ state: "hidden" })
      }
      await closeNewTask()
      await page.locator('[data-mode="week"]').click()
      await header("2027-02-03").waitFor()
      await checkToolbar()
      await openCalendarWeek(page, "2027-02-14")
      assert.deepEqual(await page.locator(".week-day-entry " + badge).allTextContents(), [
        ..."假休休休休休班",
      ])
      assert.match(await header("2027-02-14").getAttribute("aria-label"), /春节补班/)
      await shot("week")
      if (!touch) await axe(page, "holiday-week")
      await header("2027-02-14").press("Enter")
      await closeNewTask()
      await openCalendarWeek(page, "2027-02-21")
      assert.equal(await page.locator(".week-day-entry " + badge).count(), 0)
      await page.locator("#todayBtn").click()
      await header("2027-02-03").waitFor()

      // The first of October combines a long date, today, a holiday and a task.
      await page.clock.setFixedTime(new Date("2027-10-01T12:00:00+08:00"))
      await page.reload()
      const first = day("2027-10-01")
      await first.locator(badge).waitFor()
      assert.ok(
        await first.evaluate((el) => {
          const cell = el.closest(".month-cell.today")
          const date = el.firstElementChild.getBoundingClientRect()
          const tag = el.lastElementChild.getBoundingClientRect()
          const task = cell.querySelector(".month-task").getBoundingClientRect()
          const bounds = cell.getBoundingClientRect()
          return (
            (tag.left >= date.right || tag.top >= date.bottom) &&
            tag.bottom <= task.top &&
            tag.right <= bounds.right &&
            date.left >= bounds.left &&
            date.right <= bounds.right
          )
        }),
        "Date, badge and task must fit the cell at " + width,
      )
      const title = page.locator("#calendarTitle")
      assert.equal(await title.innerText(), "2027年10月")
      assert.ok(
        await title.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          const nav = document.querySelector(".calendar-navigation").getBoundingClientRect()
          return (
            rect.height <= parseFloat(getComputedStyle(el).lineHeight) + 1 &&
            rect.right <= nav.left + 1
          )
        }),
        "October title must fit before the navigation buttons at " + width,
      )
      await shot("today")
      await page.locator("#quickEditBtn").click()
      await page.locator("[data-quick-task]").first().press("Space")
      await day("2027-10-02").press("Enter")
      await page.locator('[data-cell-day="2027-10-02"] [data-change="adjusted"]').waitFor()
      assert.equal(await day("2027-10-02").locator(badge).textContent(), "假")
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }
}
module.exports = { exerciseCalendarHolidays }
