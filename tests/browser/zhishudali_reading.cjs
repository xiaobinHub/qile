/* Run in the packaged plugin fixture. Uses an isolated child, fixture lookups and a simulated legacy record. */
const assert = require("node:assert/strict")
const button = (page, name) => page.getByRole("button", { name, exact: typeof name === "string" })
const tab = (page, name) => page.getByRole("tab", { name, exact: true })
const dialog = (page) => page.getByRole("dialog")
const entry = (page) => page.locator('[data-view="plugin:zhishudali"]')
const field = (page, name) =>
  ["书名", "ISBN", "字数"].includes(name)
    ? dialog(page).getByRole("textbox", { name, exact: true })
    : dialog(page).getByLabel(name, { exact: true })
const timeline = (page) => page.locator(".zrd-month")
const activePlot = (page) => page.locator(".zrd-year-page:not([inert]) .zrd-plot")
const selectedMonths = (page) => activePlot(page).locator('.zrd-chart button[aria-pressed="true"]')
const year = new Date(Date.now() + 8 * 3600000).getUTCFullYear() - 1
const month = year + "-12"
const date = month + "-30"

async function verifyToast(page, message, capture) {
  const toast = page.locator('li[data-state="open"]').filter({ hasText: message }).last()
  await toast.waitFor()
  assert.equal(await dialog(page).getByText(message, { exact: true }).count(), 0)
  assert.ok(
    await toast.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(rect.left + 15, rect.top + 15))
    }),
    "Toast must be in front of the dialog overlay",
  )
  if (capture) await capture()
  await toast.locator('[data-slot="toast-close"]').click()
  await toast.waitFor({ state: "hidden" })
}

async function verifyEntryChoices(page) {
  const choices = dialog(page).locator(".zrd-choices")
  const left = await button(choices, /从我的订单选/).boundingBox()
  const right = await button(choices, /手工创建/).boundingBox()
  assert.ok(left.x + left.width < right.x)
  for (const key of ["y", "width", "height"]) {
    assert.ok(Math.abs(left[key] - right[key]) <= 1, JSON.stringify({ left, right }))
  }
  assert.ok(
    await choices.evaluate((row) =>
      [row, ...row.children].every((el) => el.scrollWidth <= el.clientWidth + 1),
    ),
  )
}

async function verifySingleEditor(page) {
  const modal = dialog(page)
  const isbn = await modal.locator(".zrd-isbn-input").boundingBox()
  const scan = await button(modal, "扫码或识别条码照片").boundingBox()
  const title = await field(page, "书名").boundingBox()
  const finish = await field(page, "读完日期").boundingBox()
  const right = (rect) => rect.x + rect.width
  assert.ok(isbn.y + isbn.height < title.y && title.y + title.height < finish.y)
  assert.ok(scan.width >= 43 && scan.height >= 43, JSON.stringify(scan))
  assert.ok(
    scan.x > isbn.x &&
      Math.abs(right(scan) - right(isbn)) <= 1 &&
      Math.abs(scan.y - isbn.y) <= 1 &&
      scan.y + scan.height <= isbn.y + isbn.height + 1,
    JSON.stringify({ isbn, scan }),
  )
  assert.ok(Math.abs(right(finish) - right(title)) <= 1, JSON.stringify({ title, finish }))
  assert.ok(right(await modal.boundingBox()) - right(finish) >= 14)
  assert.equal((await modal.locator(".zsd-overlay-actions").innerText()).trim(), "保存 1 本")
}

async function verifyOrderRefresh(
  page,
  orders,
  finished,
  { image, ok, pagination, screenshot, checks },
) {
  const isbn = "9787559708069"
  const row = { ...orders[0].books[0], isbn, title: "大灰狼罗克传[专著]" }
  const history = [
    { ...orders[0], books: [finished] },
    { ...orders[1], books: [finished, row] },
  ]
  const requested = []
  await page.route(
    "**/orders/history",
    (route) => {
      const { page: p, type, status } = route.request().postDataJSON()
      requested.push([p, type, status])
      return route.fulfill({
        json: ok({ items: [history[p - 1]], pagination: pagination(p, 2, 1) }),
      })
    },
    { times: 2 },
  )
  await button(page, "记一本").click()
  await button(page, /从我的订单选/).click()
  const modal = dialog(page)
  const available = modal.getByRole("radio", { name: /大灰狼罗克传/ })
  await available.waitFor()
  assert.deepEqual(requested, [
    [1, "1", "10"],
    [2, "1", "10"],
  ])
  assert.equal(await modal.locator("section").count(), 1)
  assert.equal(await modal.getByRole("radio").count(), 1)
  assert.doesNotMatch(await modal.innerText(), /验收儿童|包含其他有效借阅单|小朵朵|已于/)
  await screenshot(page, "reading-order-picker")
  checks.push(
    "Only new books from completed orders appear, skipping a fully recorded page and omitting the child and status switch",
  )

  const book = {
    isbn,
    title: "大灰狼罗克传",
    author: "郑渊洁",
    year: "2018",
    publisher: "浙江少年儿童出版社",
    volume: "",
    pages: 195,
    words: 158000,
    cover: image,
  }
  const partial = { ...book, title: "大灰狼罗克传（新版）", words: null, cover: "" }
  const responses = [[{ ...book, words: 150000 }], [book], [partial, book], []]
  const lookups = []
  await page.route(
    "**/reading/lookup",
    (route) => {
      lookups.push(route.request().postDataJSON())
      return route.fulfill({ json: ok({ items: responses.shift() }) })
    },
    { times: responses.length },
  )
  await available.click()
  await button(page, "下一步").click()
  const waitForWords = (value) =>
    page.waitForFunction(
      (words) => document.querySelector(".zrd-edit-bottom input")?.value === words,
      value,
    )
  await waitForWords("150000")
  const cover = modal.locator(".zrd-zoom img")
  assert.equal(await field(page, "书名").inputValue(), row.title)
  assert.equal(await cover.getAttribute("src"), row.cover)
  await pickDate(page, field(page, "读完日期"), date)
  await button(page, "查找书目").click()
  await waitForWords("158000")
  assert.equal(await field(page, "书名").inputValue(), book.title)
  assert.equal(await cover.getAttribute("src"), image)
  await screenshot(page, "reading-order-refreshed")
  await button(page, "查找书目").click()
  await button(modal, /大灰狼罗克传（新版）/).click()
  assert.equal(await field(page, "书名").inputValue(), partial.title)
  const beforeMiss = await modal.boundingBox()
  await button(page, "查找书目").click()
  await verifyToast(page, /小花生未找到匹配的书目/, async () => {
    assert.deepEqual(await modal.boundingBox(), beforeMiss)
    await screenshot(page, "reading-lookup-toast")
  })
  checks.push(
    "Lookup failures show a dismissible host toast above the dialog without shifting or closing the form",
  )
  assert.deepEqual(lookups, [{ isbn }, ...Array(3).fill({ isbn, refresh: true })])
  assert.equal(await field(page, "书名").inputValue(), partial.title)
  assert.equal(await field(page, "字数").inputValue(), "158000")
  assert.equal(await cover.getAttribute("src"), image)
  assert.equal((await field(page, "读完日期").innerText()).trim(), date)
  await button(page, "关闭确认阅读记录").click()
  await button(page, "放弃录入").click()
  await modal.waitFor({ state: "detached" })
  checks.push(
    "Explicit order lookup refreshes populated fields, preserves the date and retains missing values on version selection or no match",
  )
}

async function verifyCompactToolbar(page) {
  const toolbar = page.locator(".zrd-toolbar")
  assert.equal(await toolbar.getByRole("combobox").count(), 0)
  const search = await toolbar.getByLabel("搜索阅读记录").boundingBox()
  const add = await button(toolbar, "记一本").boundingBox()
  const gap = add.x - search.x - search.width
  assert.ok(search.width >= 230 && search.width <= 321, JSON.stringify(search))
  assert.ok(
    gap >= 8 && gap <= 22 && Math.abs(search.y - add.y) <= 2,
    JSON.stringify({ search, add }),
  )
}

async function verifyTimelineGroups(page) {
  const problems = await timeline(page).evaluateAll((months) => {
    const errors = []
    const center = (box) => box.top + box.height / 2
    const compact = getComputedStyle(months[0].querySelector(".zrd-day")).display === "block"
    for (const month of months) {
      const title = month.querySelector("h3")
      const heading = title.getBoundingClientRect()
      const summary = month.querySelector(".zrd-summary").getBoundingClientRect()
      if (
        !compact &&
        (Math.abs(center(heading) - center(summary)) > 1 ||
          summary.left - heading.right > 30 ||
          summary.left <= heading.right)
      )
        errors.push("Detached summary: " + title.textContent)
      if (month.scrollWidth > month.clientWidth + 1) errors.push("Overflow: " + title.textContent)
      const dates = new Set()
      for (const day of month.querySelectorAll(".zrd-day")) {
        const time = day.querySelector("time")
        const date = time.dateTime
        const weekday = "日一二三四五六"[new Date(date + "T00:00:00Z").getUTCDay()]
        if (
          dates.has(date) ||
          day.querySelectorAll("time").length !== 1 ||
          time.textContent !== date.slice(8) + "星期" + weekday
        )
          errors.push("Incorrect date: " + date)
        dates.add(date)
        if (compact) continue
        const box = time.getBoundingClientRect()
        const cover = day.querySelector(".zrd-cover").getBoundingClientRect()
        const node = getComputedStyle(time, "::after")
        const x = box.left + parseFloat(node.left)
        if (!(box.right < x && x < cover.left && Math.abs(center(box) - center(cover)) <= 1))
          errors.push("Day must align with its first book: " + date)
      }
    }
    return errors
  })
  assert.deepEqual(problems, [])
}

async function verifyBookRow(page) {
  const row = timeline(page).locator(".zrd-open").filter({ hasText: "小朵朵和超级保姆" })
  const title = await row.locator("strong").boundingBox()
  const isbn = await row.getByText("ISBN 9787501611935", { exact: true }).boundingBox()
  const words = await row.getByText("59,000 字", { exact: true }).boundingBox()
  assert.ok(isbn.y >= title.y + title.height && Math.abs(isbn.x - title.x) <= 1)
  const gap = words.x - isbn.x - isbn.width
  assert.ok(
    gap > 0 && gap <= 32 && Math.abs(words.y - isbn.y) <= 1,
    JSON.stringify({ isbn, words }),
  )
  const image = row.locator(".zrd-cover img")
  const cover = await row.locator(".zrd-cover").boundingBox()
  assert.deepEqual(await image.boundingBox(), cover)
  assert.equal(await image.evaluate((img) => getComputedStyle(img).objectFit), "cover")
  assert.ok(cover.width >= (page.viewportSize().width < 540 ? 48 : 64))
}

async function verifyReadingDetails(page, screenshot) {
  const original = page.viewportSize()
  await button(page, /小朵朵和超级保姆/).click()
  const detail = dialog(page).locator(".zrd-detail")
  assert.deepEqual(await detail.locator("dt").allTextContents(), ["读完日期", "全书字数"])
  assert.equal(await detail.locator("time").getAttribute("datetime"), date)
  assert.equal(await detail.locator("dd").last().innerText(), "59,000 字")
  for (const width of [957, 390, 320]) {
    await page.setViewportSize({ width, height: 859 })
    await screenshot(page, "reading-detail-" + width)
    const layout = await detail.evaluate((root) => {
      const rect = (selector) => root.querySelector(selector).getBoundingClientRect()
      const cover = rect(".zrd-cover")
      const title = rect(".zrd-copy")
      const stats = rect("dl")
      return {
        coverWidth: cover.width,
        titleBesideCover: title.left > cover.right,
        statsBelowTitle: stats.top > title.bottom,
        statsBelowCover: stats.top > cover.bottom,
        valuesFit: [...root.querySelectorAll("dd")].every(
          (el) => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1,
        ),
        fits: root.scrollWidth <= root.clientWidth + 1,
      }
    })
    assert.ok(
      layout.titleBesideCover && layout.statsBelowTitle && layout.valuesFit && layout.fits,
      JSON.stringify({ width, layout }),
    )
    assert.equal(layout.statsBelowCover, width < 600)
    if (width === 957) assert.ok(layout.coverWidth >= 144)
  }
  await button(page, "关闭阅读详情").click()
  await dialog(page).waitFor({ state: "detached" })
  await page.setViewportSize(original)
}

async function verifyBarValues(page, expected) {
  const chart = activePlot(page)
  const labels = chart.locator(".zrd-bar-value")
  assert.deepEqual(await labels.allTextContents(), expected)
  const problems = await chart.evaluate((plot) => {
    const bounds = plot.getBoundingClientRect()
    const rects = []
    return Array.from(plot.querySelectorAll(".zrd-bar-value")).flatMap((label) => {
      const bar = label.parentElement.getBoundingClientRect()
      const box = label.getBoundingClientRect()
      const collides = rects.some(
        (r) => r.left < box.right && r.right > box.left && r.bottom > box.top && r.top < box.bottom,
      )
      rects.push(box)
      if (
        collides ||
        !box.width ||
        !box.height ||
        box.bottom > bar.top ||
        box.top < bounds.top ||
        box.left < bounds.left ||
        box.right > bounds.right ||
        Math.abs(box.left + box.width / 2 - (bar.left + bar.width / 2)) > 1
      )
        return [label.textContent]
      return []
    })
  })
  assert.deepEqual(problems, [])
}

async function waitForYear(page) {
  await page.waitForFunction(() => {
    const viewport = document.querySelector(".zrd-year-viewport")
    const active = viewport.querySelector(".zrd-year-page:not([inert])")
    return (
      !viewport.querySelector(".zrd-year-track").getAnimations().length &&
      Math.abs(active.getBoundingClientRect().left - viewport.getBoundingClientRect().left) < 1
    )
  })
}

async function swipeChart(page, dx, dy = 0, { preview, cancel, interrupt, reduced } = {}) {
  const plot = activePlot(page)
  const { x, y, width, height } = await plot.boundingBox()
  const point = { identifier: 1, clientX: x + width / 2, clientY: y + height / 2 }
  const end = { ...point, clientX: point.clientX + dx, clientY: point.clientY + dy }
  await plot.dispatchEvent("touchstart", { touches: [point], changedTouches: [point] })
  if (preview || cancel) {
    const middle = { ...point, clientX: point.clientX + dx / 2 }
    await plot.dispatchEvent("touchmove", { touches: [middle], changedTouches: [middle] })
    assert.ok(Math.abs((await plot.boundingBox()).x - x - dx / 2) < 1)
  }
  await plot.dispatchEvent("touchmove", { touches: [end], changedTouches: [end] })
  if (preview || cancel) {
    assert.ok(Math.abs((await plot.boundingBox()).x - x - dx) < 1)
    assert.equal(await page.getByLabel("报告年份").inputValue(), String(year + 1))
    const neighbor = await page.locator(".zrd-year-page[inert]").boundingBox()
    assert.ok(neighbor.x < x && neighbor.x + neighbor.width > x + dx - 40)
    await preview?.()
  }
  await plot.dispatchEvent(cancel ? "touchcancel" : "touchend", {
    touches: [],
    changedTouches: [end],
  })
  if (preview || cancel || interrupt || reduced) {
    const glide = await page.locator(".zrd-year-track").evaluate((el) => el.getAnimations().length)
    assert.equal(glide, reduced ? 0 : 1)
  }
  if (interrupt) return
  await waitForYear(page)
}

async function verifyDenseChart(page, screenshot, ok) {
  // Keep two-digit book counts close to the word labels in every month.
  const items = Array.from({ length: 120 }, (_, i) => ({
    id: String(i),
    title: "测试图书 " + (i + 1),
    isbn: "",
    words: 23450,
    date: [year, 12 - Math.floor(i / 10), 10 - (i % 10)]
      .map((n) => String(n).padStart(2, "0"))
      .join("-"),
  }))
  await page.route("**/reading/list", (route) =>
    route.fulfill({ json: ok({ items, next: null, revision: 1 }) }),
  )
  await page.reload()
  await entry(page).click()
  await tab(page, "阅读记录").click()
  const picker = page.getByLabel("报告年份")
  await picker.selectOption(String(year))
  for (const width of [1324, 820, 1024, 390]) {
    await page.setViewportSize({ width, height: 768 })
    await screenshot(page, "reading-dense-" + width)
    await verifyTimelineGroups(page)
    await verifyBarValues(page, Array(12).fill(["23.45", "10"]).flat())
  }
  // Send native touch input to a real bar to catch scroll or synthesized month clicks.
  await page.setViewportSize({ width: 1180, height: 820 })
  const bar = await activePlot(page).locator(".zrd-bars .zrd-book-bar").nth(5).boundingBox()
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true })
    const gesture = async (dx, dy) => {
      for (let i = 0; i <= 6; i++) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: i ? "touchMove" : "touchStart",
          touchPoints: [
            { x: bar.x + bar.width / 2 + (dx * i) / 6, y: bar.y + bar.height / 2 + (dy * i) / 6 },
          ],
        })
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await waitForYear(page)
    }
    await gesture(-120, 0)
    await activePlot(page).locator(".zrd-no-months").waitFor()
    assert.equal(await picker.inputValue(), String(year + 1))
    await gesture(120, 0)
    await activePlot(page).locator(".zrd-no-months").waitFor({ state: "detached" })
    assert.equal(await picker.inputValue(), String(year))
    assert.equal(await selectedMonths(page).count(), 0)
    assert.equal(await timeline(page).count(), 12)
    await gesture(0, -120)
    await page.waitForFunction(() => document.querySelector(".zrd-scroll").scrollTop > 30)
    assert.equal(await picker.inputValue(), String(year))
  } finally {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false })
    await cdp.detach()
  }
}

async function pickDate(page, trigger, target) {
  const current = (await trigger.innerText()).trim()
  const monthIndex = (day) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7))
  const delta = monthIndex(target) - monthIndex(current)
  assert.ok(Number.isFinite(delta) && Math.abs(delta) <= 24)
  await trigger.click()
  const picker = page.locator(".shared-calendar")
  await picker.waitFor()
  const nav = picker.locator("nav button")
  for (let i = 0; i < Math.abs(delta); i++) await nav.nth(delta < 0 ? 0 : 1).click()
  await picker.locator('[data-day="' + target + '"] button').click()
  await picker.waitFor({ state: "detached" })
  assert.equal((await trigger.innerText()).trim(), target)
}

async function barcode(page, isbn) {
  // EAN-13, leading digit 9 and its LGGLGL parity pattern.
  const digits = [
    "0001101",
    "0011001",
    "0010011",
    "0111101",
    "0100011",
    "0110001",
    "0101111",
    "0111011",
    "0110111",
    "0001011",
  ]
  const invert = (s) => s.replace(/[01]/g, (c) => (c === "1" ? "0" : "1"))
  const left = isbn
    .slice(1, 7)
    .split("")
    .map((c, i) => ("LGGLGL"[i] === "L" ? digits[c] : invert([...digits[c]].reverse().join(""))))
  const right = isbn
    .slice(7)
    .split("")
    .map((c) => invert(digits[c]))
  const data = await page.evaluate(
    (bits) => {
      const canvas = document.createElement("canvas")
      canvas.width = 575
      canvas.height = 200
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "white"
      ctx.fillRect(0, 0, 575, 200)
      ctx.fillStyle = "black"
      for (let i = 0; i < bits.length; i++)
        if (bits[i] === "1") ctx.fillRect(50 + i * 5, 12, 5, 170)
      return canvas.toDataURL("image/png")
    },
    "101" + left.join("") + "01010" + right.join("") + "101",
  )
  return {
    name: "barcode.png",
    mimeType: "image/png",
    buffer: Buffer.from(data.split(",")[1], "base64"),
  }
}

async function installTestCamera(page, isbn, height = 500) {
  const photo = await barcode(page, isbn)
  await page.evaluate(
    async ({ src, height }) => {
      const sample = new Image()
      sample.src = src
      await sample.decode()
      const canvas = document.createElement("canvas")
      canvas.width = 800
      canvas.height = height
      const ctx = canvas.getContext("2d")
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        window.cameraRequest = constraints
        window.readyToRead = false
        const stream = canvas.captureStream(6)
        const track = stream.getVideoTracks()[0]
        window.testTrack = track
        const render = () => {
          if (track.readyState !== "live") return
          ctx.fillStyle = "#eee8d7"
          ctx.fillRect(0, 0, canvas.width, height)
          ctx.drawImage(sample, 112, height / 2 - 100)
          // Keep the end guard obscured until the preview has been checked.
          if (!window.readyToRead) {
            ctx.fillStyle = "white"
            ctx.fillRect(620, height / 2 - 100, 20, 200)
          }
          requestAnimationFrame(render)
        }
        render()
        return stream
      }
    },
    { src: "data:image/png;base64," + photo.buffer.toString("base64"), height },
  )
}

async function waitForPreview(page) {
  await page.locator(".zrd-scan-frame").waitFor()
  await page.locator(".zrd-fields").waitFor({ state: "hidden" })
  await page.locator(".zrd-camera video").waitFor()
  await page.waitForFunction(() => {
    const video = document.querySelector(".zrd-camera video")
    if (!video || video.readyState < 2 || !video.videoWidth || video.currentTime < 0.2) return false
    const ctx = document.createElement("canvas").getContext("2d")
    ctx.drawImage(video, 0, 0, 8, 8, 0, 0, 1, 1)
    return ctx.getImageData(0, 0, 1, 1).data[0] > 80
  })
  const camera = await page.evaluate(() => window.cameraRequest)
  assert.equal(camera.audio, false)
  assert.equal(camera.video.facingMode.ideal, "environment")
}

module.exports = async function verifyReading({
  desktop,
  webkit,
  origin,
  childId,
  checks,
  watch,
  mockLibrary,
  mockCoverCdn,
  signIn,
  screenshot,
  noOverflow,
  image,
  orderRecords,
  ok,
  pagination,
}) {
  const page = await desktop.newPage({ viewport: { width: 1280, height: 850 } })
  watch(page)
  page.setDefaultTimeout(7000)
  const routes = "**/plugins/zhishudali/runtime/**"
  await mockCoverCdn(page)
  await page.route(routes, mockLibrary(false).respond)
  const xhs = "**/reading/lookup"
  const hits = []
  const samples = [
    {
      title: "小朵朵和超级保姆",
      isbn: "9787501611935",
      words: 59000,
      publisher: "天天出版社",
      author: "汤素兰",
    },
    {
      title: "西游记",
      isbn: "9787549119950",
      words: null,
      publisher: "南方日报出版社",
      author: "吴承恩",
    },
    {
      title: "南村传奇",
      isbn: "9787556236572",
      words: 100000,
      publisher: "湖南少年儿童出版社",
      author: "汤素兰",
    },
  ]
  const suspect = {
    title: "宇宙与地球",
    isbn: "9787541065538",
    words: 300000,
    pages: 159,
    publisher: "四川美术出版社",
    author: "童彩",
  }
  const borrowed = {
    title: "郑渊洁给孩子的励志书 用乐观与世界相处",
    isbn: "9787521718737",
    words: 80000,
    publisher: "中信出版集团",
    author: "郑渊洁",
    cover: image,
  }
  const rescan = {
    isbn: "9787111642404",
    title: "数据中台：让数据用起来",
    author: "",
    publisher: "",
    cover: "",
    words: null,
  }
  function lookup(route) {
    const body = route.request().postDataJSON()
    assert.deepEqual(Object.keys(body), ["isbn"])
    hits.push(body.isbn)
    const items = [...samples, suspect, borrowed, rescan]
      .filter((b) => b.isbn === body.isbn)
      .map((b) => ({ volume: "", year: "2017", pages: 176, cover: image, ...b }))
    return route.fulfill({ json: ok({ items }) })
  }
  await page.route(xhs, lookup)
  const coverFile = {
    name: "cover.png",
    mimeType: "image/png",
    buffer: Buffer.from(image.split(",")[1], "base64"),
  }
  const saves = []
  await page.route("**/reading/save", (route) => {
    const b = route.request().postDataJSON()
    saves.push(b.isbn)
    return route.continue()
  })
  let tablet, ipad
  try {
    await signIn(page, origin, childId)
    await entry(page).click()
    await tab(page, "阅读记录").click()
    await button(page, /手工创建/).waitFor()
    assert.equal(new URL(page.url()).origin, origin)
    assert.match(await page.title(), /成长计划/)
    assert.equal(
      await page.locator("vite-error-overlay, #webpack-dev-server-client-overlay").count(),
      0,
    )
    assert.ok(await button(page, /从我的订单选/).isDisabled())
    await screenshot(page, "pc-reading-empty")
    assert.equal(await page.locator(".zrd-choice").count(), 2)
    assert.equal(await button(page, /扫码或输入 ISBN/).count(), 0)
    await button(page, "记一本").click()
    assert.equal(await dialog(page).locator(".zrd-choice").count(), 2)
    assert.equal(await button(page, /扫码或输入 ISBN/).count(), 0)
    await page.setViewportSize({ width: 789, height: 773 })
    await screenshot(page, "pc-reading-choices")
    await verifyEntryChoices(page)
    await dialog(page)
      .getByRole("button", { name: /手工创建/ })
      .click()
    await field(page, "读完日期").waitFor()
    assert.equal(await field(page, "字数单位").count(), 0)
    assert.equal(await button(page, "拍照").count(), 0)
    assert.equal(await page.locator(".zrd-cover-edit [capture]").count(), 0)
    assert.equal(await dialog(page).locator(".zrd-fields select").count(), 0)
    await screenshot(page, "pc-reading-form")
    await verifySingleEditor(page)
    await field(page, "读完日期").click()
    const calendar = page.locator(".shared-calendar")
    await calendar.waitFor()
    await screenshot(page, "pc-reading-calendar")
    assert.ok(
      (await calendar.locator("[data-day] button:disabled").count()) > 0 ||
        (await calendar.locator("[data-today]").count()) === 1,
    )
    await calendar.locator("nav button").last().click()
    assert.ok(
      (await calendar.locator("[data-day]:not([data-outside]) button:disabled").count()) >= 28,
    )
    await page.keyboard.press("Escape")
    await calendar.waitFor({ state: "detached" })
    await dialog(page).getByText("确认阅读记录").waitFor()
    const selected = field(page, "读完日期")
    await pickDate(page, selected, (await selected.innerText()).trim())
    checks.push(
      "Only order and manual entry remain, and the shared PC date picker blocks future dates and dismisses independently",
    )
    await page.evaluate(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: async () => {
            throw new DOMException("Denied", "NotAllowedError")
          },
        },
      })
    })
    await button(page, "扫码或识别条码照片").click()
    await page
      .getByRole("dialog", { name: "扫描 ISBN 条码" })
      .getByText(/相机权限未开启/)
      .waitFor()
    await screenshot(page, "pc-camera-denied")
    await field(page, "识别条码照片").setInputFiles(await barcode(page, samples[0].isbn))
    await button(page, "更换封面").waitFor()
    assert.equal(await button(page, "拍照").count(), 0)
    assert.equal(await field(page, "书名").inputValue(), samples[0].title)
    assert.equal(await field(page, "字数").inputValue(), "59000")
    await pickDate(page, field(page, "读完日期"), date)
    await screenshot(page, "pc-reading-matched")
    await button(page, "保存 1 本").click()
    await timeline(page).getByText("59,000 字").waitFor()
    await page.setViewportSize({ width: 1280, height: 850 })
    for (const sample of samples.slice(1)) {
      await button(page, "记一本").click()
      await button(page, /手工创建/).click()
      await field(page, "ISBN").fill(sample.isbn)
      await button(page, "查找书目").click()
      await button(page, "更换封面").waitFor()
      await pickDate(page, field(page, "读完日期"), sample.words ? month + "-16" : date)
      if (!sample.words) {
        assert.equal(await field(page, "字数").inputValue(), "")
        assert.equal(await dialog(page).locator(".zrd-note, .zrd-review, .zrd-error").count(), 0)
        await button(page, "保存 1 本").click()
        await verifyToast(page, "请填写字数")
        assert.equal(saves.length, 1)
        await field(page, "字数").fill("50000")
      }
      await button(page, "保存 1 本").click()
      await dialog(page).waitFor({ state: "detached" })
      await timeline(page).locator(".zrd-copy").getByText(sample.title).waitFor()
    }
    assert.deepEqual(
      saves,
      samples.map((s) => s.isbn),
    )
    await timeline(page).getByText("20.9 万字").waitFor()
    await verifyReadingDetails(page, screenshot)
    checks.push(
      "Reading details keep title and ISBN beside the full cover and move the date and words below it on narrow screens",
    )
    // Simulate a pre-upgrade book with missing words. The later edit uses its real ID and revision.
    await page.route(
      "**/reading/list",
      async (route) => {
        const response = await route.fetch()
        const json = await response.json()
        const old = json.data.items.find((b) => b.isbn === samples[1].isbn)
        old.words = null
        old.wordSource = ""
        await route.fulfill({ response, json })
      },
      { times: 1 },
    )
    await page.reload()
    await entry(page).click()
    await tab(page, "阅读记录").click()
    await timeline(page).getByText("1 本待补").waitFor()
    await timeline(page).getByText("15.9 万字").waitFor()
    checks.push(
      "Manual entry supports barcode photos after camera denial, ISBN lookup, and requires missing word counts before save",
    )
    assert.equal(await timeline(page).locator(".zrd-row").count(), 3)
    assert.deepEqual(
      await timeline(page)
        .locator("time")
        .evaluateAll((items) => items.map((t) => t.dateTime)),
      [date, month + "-16"],
    )
    assert.equal(await timeline(page).locator(".zrd-day").first().locator(".zrd-row").count(), 2)
    await verifyTimelineGroups(page)
    checks.push(
      "Timeline groups share one date and weekday per day, with the monthly totals beside the heading",
    )
    await page.getByLabel("报告年份").selectOption(String(year))
    assert.equal(await button(page, "待补字数").count(), 0)
    const yearBox = await page.getByLabel("报告年份").boundingBox()
    assert.ok(yearBox.width < 100 && yearBox.height <= 36)
    assert.equal(await page.locator(".zrd-report + .zrd-toolbar").count(), 1)
    const total = page.locator(".zrd-stat").last()
    await total.click()
    await total.getByText("159,000").waitFor()
    await total.click()
    const chart = activePlot(page).locator(".zrd-chart button")
    assert.equal(await chart.count(), 12)
    const december = chart.last()
    assert.match(await december.getAttribute("aria-label"), /3 本 · 159,000 字 · 1 本待补/)
    const bars = await december
      .locator(".zrd-bars i")
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
    assert.equal(bars.length, 2)
    assert.ok(bars.every((height) => height > 10))
    await verifyBarValues(page, ["15.9", "3"])
    await screenshot(page, "pc-reading-timeline")
    await page.setViewportSize({ width: 1920, height: 960 })
    await noOverflow(page)
    await verifyCompactToolbar(page)
    const wide = await page.locator(".zrd-scroll").evaluate((pane) => {
      const bounds = pane.getBoundingClientRect()
      const rect = (selector) => pane.querySelector(selector).getBoundingClientRect()
      return {
        left: [".zrd-overview", ".zrd-toolbar", ".zrd-month"].map(
          (s) => rect(s).left - bounds.left,
        ),
        right: [".zrd-monthly", ".zrd-toolbar", ".zrd-month"].map(
          (s) => bounds.right - rect(s).right,
        ),
        isbn: Array.from(
          pane.querySelectorAll(".zrd-open .zrd-copy small"),
          (el) => el.getBoundingClientRect().left,
        ),
      }
    })
    const gutters = [...wide.left, ...wide.right]
    assert.ok(Math.min(...gutters) >= 16 && Math.max(...gutters) <= 40)
    assert.ok(Math.max(...gutters) - Math.min(...gutters) <= 1)
    assert.equal(wide.isbn.length, 3)
    assert.ok(Math.max(...wide.isbn) - Math.min(...wide.isbn) <= 1)
    await verifyBookRow(page)
    await screenshot(page, "wide-reading-timeline")
    await page.setViewportSize({ width: 1280, height: 850 })
    checks.push(
      "Wide report and timeline share compact gutters and ISBNs align even when a book needs its word count",
    )
    await december.click()
    assert.equal(await december.getAttribute("aria-pressed"), "true")
    await december.click()
    assert.equal(await selectedMonths(page).count(), 0)
    assert.equal(await page.getByLabel("报告年份").inputValue(), String(year))
    checks.push(
      "The dual-axis chart shows both series, filters the timeline and preserves its selected year",
    )
    await button(page, "补字数").click()
    await field(page, "字数").fill("50000")
    await button(page, "保存修改").click()
    await timeline(page).getByText("20.9 万字").waitFor()
    await verifyBarValues(page, ["20.9", "3"])
    checks.push("Legacy records remain editable and updating words recalculates the original month")
    await button(page, "记一本").click()
    await button(page, /手工创建/).click()
    await installTestCamera(page, suspect.isbn)
    await button(page, "扫码或识别条码照片").click()
    await waitForPreview(page)
    await screenshot(page, "pc-reading-camera")
    await page.evaluate(() => {
      window.readyToRead = true
    })
    await button(page, "确认字数").waitFor()
    await page.waitForFunction(() => window.testTrack.readyState === "ended")
    await button(page, "保存 1 本").click()
    await verifyToast(page, "请先核对并确认单册字数")
    assert.equal(await field(page, "字数").inputValue(), "300000")
    await button(page, "确认字数").click()
    await button(page, "保存 1 本").click()
    await timeline(page).getByText("300,000 字").waitFor()
    await page.setViewportSize({ width: 1324, height: 955 })
    await page.getByLabel("报告年份").selectOption(String(year + 1))
    await verifyBarValues(page, ["30", "1"])
    await screenshot(page, "pc-reading-values")
    await page.setViewportSize({ width: 1280, height: 850 })
    checks.push("The compact year picker switches both bar labels and empty months have no labels")
    await button(page, /宇宙与地球/).click()
    assert.equal(
      await dialog(page)
        .locator(".zrd-detail img")
        .evaluate((img) => getComputedStyle(img).objectFit),
      "contain",
    )
    await button(page, "删除记录").click()
    await button(page, "确认删除").click()
    await timeline(page).getByText("300,000 字").waitFor({ state: "detached" })
    checks.push(
      "The in-form camera decodes a generated video, releases the stream, and requires confirmation before saving suspicious counts",
    )
    await button(page, "记一本").click()
    await button(page, /手工创建/).click()
    for (const label of ["作者", "出版社", "卷册或版次", "页数", "出版年月", "字数单位"])
      assert.equal(await field(page, label).count(), 0)
    const before = saves.length
    async function reject(message) {
      await button(page, "保存 1 本").click()
      await verifyToast(page, message)
      assert.equal(saves.length, before)
    }
    await reject("请填写书名")
    await field(page, "书名").fill("手工封面测试")
    await reject("请填写 ISBN")
    await field(page, "ISBN").fill("123")
    await reject("请核对 ISBN 的长度和校验位")
    await field(page, "ISBN").fill("978-7-5016-1193-5")
    await reject("请填写字数")
    for (const bad of ["0", "5.9", "5万", "-1"]) {
      await field(page, "字数").fill(bad)
      await reject("字数请填写 1 到 999999999 之间的整数")
    }
    await field(page, "字数").fill("36000")
    await reject("请上传图书封面")
    await field(page, "上传封面").setInputFiles(coverFile)
    await button(page, "更换封面").waitFor()
    await button(page, "保存 1 本").click()
    await verifyToast(page, /已于 .* 读完，请修改原记录/)
    await field(page, "ISBN").fill("9787559702661")
    await screenshot(page, "pc-reading-manual")
    checks.push(
      "A missing title, ISBN, cover or word count, an invalid integer and an existing ISBN cannot be saved",
    )
    await button(page, "保存 1 本").click()
    const cover = page.locator(".zrd-open").filter({ hasText: "手工封面测试" }).locator("img")
    await cover.waitFor()
    assert.ok((await cover.getAttribute("src")).startsWith("/api/children/" + childId + "/assets/"))
    await page.waitForFunction(() => document.querySelector(".zrd-open img")?.naturalWidth > 0)
    await page.unroute(routes)
    await page.route(routes, mockLibrary(true, { initialRevision: 1 }).respond)
    await page.route(xhs, lookup)
    const orders = orderRecords.slice(0, 2).map((o, i) => ({
      ...o,
      status: "10",
      books: [
        {
          ...o.books[0],
          id: String(i),
          recordId: String(900 + i),
          isbn: i === 0 ? borrowed.isbn : "",
          author: "郑渊洁",
          publisher: i === 0 ? "中信出版集团" : "浙江少年儿童出版社",
          year: i === 0 ? "2020" : "2018",
          volume: "1:1",
          cover: "",
          title: ["用乐观与世界相处", "大灰狼罗克传"][i],
        },
      ],
    }))
    const finished = {
      ...orderRecords[0].books[1],
      title: samples[0].title,
      isbn: "978-7-5016-1193-5",
    }
    orders[0].books.push(finished)
    await page.route("**/orders/history", (route) => {
      const { page: p } = route.request().postDataJSON()
      return route.fulfill({
        json: ok({ items: orders.slice(p - 1, p), pagination: pagination(p, 2, 1) }),
      })
    })
    await page.reload()
    await entry(page).click()
    await tab(page, "阅读记录").click()
    await verifyOrderRefresh(page, orderRecords, finished, {
      image,
      ok,
      pagination,
      screenshot,
      checks,
    })
    await tab(page, "我的").click()
    await button(page, "我的订单").click()
    await button(page, "记为读完").first().click()
    assert.equal(await dialog(page).getByText(samples[0].title).count(), 0)
    const orderDialog = dialog(page)
    const optimistic = orderDialog.getByRole("radio", { name: /用乐观/ })
    const wolf = orderDialog.getByRole("radio", { name: /大灰狼/ })
    await optimistic.check()
    await button(page, "查看其他借阅单").click()
    await button(page, "加载更多借阅单").click()
    await wolf.check()
    assert.ok(!(await optimistic.isChecked()))
    assert.equal(await orderDialog.getByRole("radio", { checked: true }).count(), 1)
    assert.equal(await orderDialog.getByRole("checkbox").count(), 0)
    assert.doesNotMatch(await orderDialog.innerText(), /统一读完日期|已选|第 [12] 本/)
    await screenshot(page, "reading-single-order")
    await button(page, "下一步").click()
    assert.equal(await field(page, "书名").inputValue(), "大灰狼罗克传")
    assert.equal(await orderDialog.locator(".zrd-editor").count(), 1)
    assert.equal(await field(page, "读完日期").count(), 1)
    assert.doesNotMatch(await orderDialog.innerText(), /统一读完日期|第 [12] 本|保存 2 本/)
    await button(page, "重新选书").click()
    assert.ok(await wolf.isChecked())
    await optimistic.check()
    assert.ok(!(await wolf.isChecked()))
    await button(page, "下一步").click()
    await button(page, "更换封面").waitFor()
    assert.equal(await field(page, "书名").inputValue(), "用乐观与世界相处")
    assert.equal(await field(page, "字数").inputValue(), "80000")
    await pickDate(page, field(page, "读完日期"), year + "-09-14")
    const submissions = []
    await page.route("**/reading/save", (route) => {
      submissions.push(route.request().postDataJSON().isbn)
      if (submissions.length === 2)
        return route.fulfill({
          json: { ok: false, error: { code: "TEST_ERROR", message: "测试中断" } },
        })
      return route.continue()
    })
    await button(page, "保存 1 本").click()
    await button(page, "查看阅读记录").click()
    await timeline(page).getByText("用乐观与世界相处").waitFor()
    assert.equal(await timeline(page).locator(".zrd-row").count(), 1)
    assert.deepEqual(submissions, [borrowed.isbn])
    checks.push(
      "Order selection is exclusive across pages, reselecting replaces the draft and only one book is saved",
    )

    await button(page, "记一本").click()
    await button(page, /从我的订单选/).click()
    await wolf.check()
    assert.equal(await orderDialog.getByRole("radio").count(), 1)
    await button(page, "下一步").click()
    await pickDate(page, field(page, "读完日期"), year + "-10-05")
    await button(page, "保存 1 本").click()
    await verifyToast(page, "请填写 ISBN")
    await field(page, "ISBN").fill("9787559708069")
    await field(page, "字数").fill("158000")
    await button(page, "保存 1 本").click()
    await verifyToast(page, "请上传图书封面")
    assert.deepEqual(submissions, [borrowed.isbn])
    await field(page, "上传封面").setInputFiles(coverFile)
    await button(page, "更换封面").waitFor()
    await button(page, "保存 1 本").click()
    await verifyToast(page, "测试中断")
    assert.equal(await field(page, "书名").inputValue(), "大灰狼罗克传")
    assert.equal(await field(page, "字数").inputValue(), "158000")
    assert.equal((await field(page, "读完日期").innerText()).trim(), year + "-10-05")
    await button(page, "保存 1 本").click()
    await dialog(page).waitFor({ state: "detached" })
    await timeline(page).locator(".zrd-copy").getByText("大灰狼罗克传").waitFor()
    assert.deepEqual(submissions, [borrowed.isbn, "9787559708069", "9787559708069"])
    checks.push(
      "Single-book validation and failed saves show toasts and retain the selected book for retry",
    )
    const archived = page
      .locator(".zrd-open")
      .filter({ hasText: "用乐观与世界相处" })
      .locator("img")
    assert.ok(
      (await archived.getAttribute("src")).startsWith("/api/children/" + childId + "/assets/"),
    )
    assert.equal(
      await archived.evaluate(async (img) => {
        await img.decode()
        return img.naturalWidth
      }),
      4,
    )
    checks.push(
      "The selected ISBN fills missing words and cover, preserves the order title, and loads the saved cover through the private child route",
    )
    await screenshot(page, "pc-reading-connected")
    await button(page, "记一本").click()
    await button(page, /从我的订单选/).click()
    await dialog(page).getByText("暂无可添加的图书").waitFor()
    assert.equal(await dialog(page).getByRole("radio").count(), 0)
    assert.ok(await button(page, "下一步").isDisabled())
    await button(page, "关闭从我的订单选").click()
    await dialog(page).waitFor({ state: "detached" })
    checks.push(
      "The picker hides saved books by ISBN or library record and shows an empty state once all pages are exhausted",
    )
    await page.setViewportSize({ width: 1008, height: 955 })
    await page.getByLabel("报告年份").selectOption(String(year))
    await verifyCompactToolbar(page)
    const search = page.getByLabel("搜索阅读记录")
    await verifyTimelineGroups(page)
    await verifyBookRow(page)
    await search.hover()
    await screenshot(page, "reading-toolbar-1008")
    checks.push(
      "Timeline search sits beside the add button at tablet and desktop widths without a month dropdown",
    )
    const allMonths = await timeline(page).locator("h3").allTextContents()
    assert.ok(allMonths.length > 1)
    for (const term of ["南村", "978-7-5491-1995-0", "西游"]) {
      await search.fill(term)
      assert.equal(await timeline(page).locator(".zrd-row").count(), 1)
    }
    await search.fill("")
    const october = activePlot(page).locator(".zrd-chart button").nth(9)
    await october.click()
    assert.equal(await timeline(page).locator(".zrd-row").count(), 1)
    await timeline(page).getByText("大灰狼罗克传").waitFor()
    await october.click()
    assert.deepEqual(await timeline(page).locator("h3").allTextContents(), allMonths)
    await page.setViewportSize({ width: 390, height: 844 })
    await noOverflow(page)
    assert.equal(await page.locator(".zrd-toolbar select").count(), 0)
    assert.ok((await search.boundingBox()).width >= 220)
    await verifyBarValues(page, ["8", "1", "15.8", "1", "20.9", "3"])
    for (const selector of [".zsd-nav", ".zrd-main", ".zrd-row"]) {
      assert.ok(
        await page
          .locator(selector)
          .first()
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        selector,
      )
    }
    await verifyBookRow(page)
    await screenshot(page, "narrow-reading-timeline")
    checks.push(
      "Timeline rows fill larger thumbnails and keep ISBN and words together under the title across screen sizes, with the full cover in details",
    )
    await button(page, "记一本").click()
    await screenshot(page, "narrow-reading-choices")
    await verifyEntryChoices(page)
    await button(page, /手工创建/).click()
    await field(page, "读完日期").waitFor()
    await screenshot(page, "narrow-reading-form")
    await verifySingleEditor(page)
    await noOverflow(page)
    await page.keyboard.press("Escape")
    await dialog(page).waitFor({ state: "detached" })
    await page.setViewportSize({ width: 1280, height: 850 })
    assert.deepEqual(
      hits,
      [...samples, suspect, borrowed].map((sample) => sample.isbn),
    )
    checks.push("Timeline filters by title, ISBN and month, and fits a narrow viewport")
    checks.push(
      "Both order entry points support single selection, manual ISBN completion and viewing a saved book",
    )
    await verifyDenseChart(page, screenshot, ok)
    checks.push(
      "Dense labels stay separate and Chromium touch input on a bar allows year swipes and vertical scrolling",
    )
    tablet = await webkit.launch()
    ipad = await tablet.newPage({
      viewport: { width: 820, height: 1180 },
      hasTouch: true,
      isMobile: true,
    })
    ipad.setDefaultTimeout(8000)
    watch(ipad)
    await mockCoverCdn(ipad)
    await ipad.route(routes, mockLibrary(true, { initialRevision: 1 }).respond)
    await signIn(ipad, origin, childId)
    await entry(ipad).tap()
    await tab(ipad, "阅读记录").tap()
    await ipad.waitForFunction(() => document.querySelector(".zrd-open img")?.naturalWidth > 0)
    await noOverflow(ipad)
    await verifyCompactToolbar(ipad)
    await verifyTimelineGroups(ipad)
    await verifyBookRow(ipad)
    await screenshot(ipad, "ipad-reading-timeline")
    await ipad.evaluate(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: () =>
            new Promise((resolve) => {
              window.allowCamera = () =>
                resolve({
                  getTracks: () => [
                    {
                      stop: () => {
                        window.released = true
                      },
                    },
                  ],
                })
            }),
        },
      })
    })
    await button(ipad, /手工封面测试/).tap()
    await dialog(ipad).getByText("全书字数", { exact: true }).waitFor()
    await screenshot(ipad, "ipad-reading-detail")
    await button(ipad, "修改记录").tap()
    assert.equal(await button(ipad, "拍照").count(), 0)
    const originalIsbn = await field(ipad, "ISBN").inputValue()
    await button(ipad, "扫码或识别条码照片").tap()
    await ipad.getByRole("dialog", { name: "扫描 ISBN 条码" }).locator(".zrd-scan-frame").waitFor()
    await screenshot(ipad, "ipad-scanner-opening")
    await button(ipad, "关闭扫描 ISBN 条码").tap()
    await ipad.evaluate(() => window.allowCamera())
    await ipad.waitForFunction(() => window.released)
    assert.equal(await field(ipad, "ISBN").inputValue(), originalIsbn)
    checks.push(
      "iPad opens a dedicated scan frame immediately and drops late camera grants after cancellation",
    )
    assert.equal(await field(ipad, "读完日期").getAttribute("type"), "date")
    await field(ipad, "读完日期").fill("")
    await button(ipad, "保存修改").tap()
    await verifyToast(ipad, "请选择读完日期，不能晚于今天")
    await field(ipad, "读完日期").fill(year + "-11-09")
    await field(ipad, "书名").fill("舒克贝塔历险记")
    assert.equal(await field(ipad, "字数单位").count(), 0)
    await field(ipad, "字数").fill("36000")
    await screenshot(ipad, "ipad-reading-edit")
    await button(ipad, "保存修改").tap()
    await timeline(ipad).getByText("舒克贝塔历险记").waitFor()
    const picker = ipad.getByLabel("报告年份")
    assert.equal(await picker.inputValue(), String(year + 1))
    await swipeChart(ipad, -130)
    await swipeChart(ipad, 18)
    await swipeChart(ipad, 60, -90)
    await swipeChart(ipad, 220, 0, { cancel: true })
    assert.equal(await picker.inputValue(), String(year + 1))
    await swipeChart(ipad, 315, 0, { preview: () => screenshot(ipad, "ipad-reading-swipe") })
    assert.equal(await picker.inputValue(), String(year))
    checks.push(
      "The WebKit chart follows two drag positions, reveals the adjacent year and glides to rest on release or cancellation",
    )
    await verifyBarValues(ipad, ["8", "1", "15.8", "1", "3.6", "1", "20.9", "3"])
    const tabletMonths = await timeline(ipad).locator("h3").allTextContents()
    const decemberBar = activePlot(ipad).locator(".zrd-chart button").last()
    await decemberBar.tap()
    assert.equal(await decemberBar.getAttribute("aria-pressed"), "true")
    await swipeChart(ipad, 120)
    assert.equal(await decemberBar.getAttribute("aria-pressed"), "true")
    await swipeChart(ipad, -120)
    assert.equal(await picker.inputValue(), String(year + 1))
    assert.equal(await selectedMonths(ipad).count(), 0)
    assert.deepEqual(await timeline(ipad).locator("h3").allTextContents(), tabletMonths)
    await verifyBarValues(ipad, [])
    await swipeChart(ipad, 185, 0, { interrupt: true })
    await swipeChart(ipad, -150)
    assert.equal(await picker.inputValue(), String(year + 1))
    await ipad.emulateMedia({ reducedMotion: "reduce" })
    await swipeChart(ipad, 130, 0, { reduced: true })
    await ipad.emulateMedia({ reducedMotion: "no-preference" })
    assert.equal(await picker.inputValue(), String(year))
    checks.push(
      "A reverse swipe can interrupt the glide, and reduced motion skips the release animation",
    )
    checks.push(
      "WebKit swipes navigate available years, keep month taps distinct and ignore short or vertical gestures",
    )
    await ipad.locator(".zrd-stat").last().getByText("48.3").waitFor()
    assert.match(
      await activePlot(ipad).locator(".zrd-chart button").last().getAttribute("aria-label"),
      /3 本 · 209,000 字/,
    )
    await screenshot(ipad, "ipad-reading-report")
    await button(ipad, /舒克贝塔历险记/).tap()
    await button(ipad, "删除记录").tap()
    await button(ipad, "确认删除").tap()
    await timeline(ipad).getByText("舒克贝塔历险记").waitFor({ state: "detached" })
    await ipad.route(xhs, lookup)
    await ipad.setViewportSize({ width: 1366, height: 1024 })
    await verifyBookRow(ipad)
    await screenshot(ipad, "ipad-reading-rows-landscape")
    await button(ipad, "记一本").tap()
    await screenshot(ipad, "ipad-reading-choices-landscape")
    await verifyEntryChoices(ipad)
    await button(ipad, /手工创建/).tap()
    await field(ipad, "ISBN").fill(samples[0].isbn)
    await screenshot(ipad, "ipad-reading-form")
    await verifySingleEditor(ipad)
    checks.push(
      "Single-book forms put the scan target inside the first ISBN row, align the date with the title and omit the child name from the footer",
    )
    const lookupButton = button(ipad, "查找书目")
    const preview = ipad.locator(".zrd-zoom img")
    async function verifyPreview() {
      // WebKit selects the source of a lazy image asynchronously after insertion.
      await ipad.waitForFunction((src) => {
        const img = document.querySelector(".zrd-zoom img")
        return img?.currentSrc === src && img.complete && img.naturalWidth > 0
      }, image)
      await preview.evaluate((img) => img.decode())
    }
    await lookupButton.tap()
    await verifyPreview()
    await field(ipad, "读完日期").fill(date)
    await field(ipad, "书名").fill("小朵朵和超级保姆（修订版）")
    await field(ipad, "字数").fill("61000")
    // Hold the second response so the layout check includes the in-flight state.
    const positions = [await dialog(ipad).boundingBox()]
    await button(ipad, "移除封面").tap()
    await button(ipad, "上传封面").waitFor()
    assert.equal(await preview.count(), 0)
    positions.push(await dialog(ipad).boundingBox())
    let resume
    const pause = new Promise((resolve) => {
      resume = resolve
    })
    await ipad.route(
      xhs,
      async (route) => {
        await pause
        return lookup(route)
      },
      { times: 1 },
    )
    try {
      await lookupButton.tap()
      await ipad.locator('.zrd-lookup[aria-busy="true"]').waitFor()
      assert.ok(await lookupButton.isDisabled())
      positions.push(await dialog(ipad).boundingBox())
    } finally {
      resume()
    }
    await verifyPreview()
    assert.equal(await field(ipad, "书名").inputValue(), "小朵朵和超级保姆（修订版）")
    assert.equal(await field(ipad, "字数").inputValue(), "61000")
    assert.equal(await field(ipad, "读完日期").inputValue(), date)
    await screenshot(ipad, "ipad-cover-restored")
    positions.push(await dialog(ipad).boundingBox())
    for (const key of ["x", "y", "width", "height"]) {
      assert.ok(
        positions.every((box) => Math.abs(box[key] - positions[0][key]) <= 1),
        JSON.stringify(positions),
      )
    }
    checks.push(
      "Repeating a manual ISBN lookup restores a deleted cover without moving the dialog or overwriting edits, even on a slow response",
    )
    await button(ipad, "关闭确认阅读记录").tap()
    await button(ipad, "放弃录入").tap()
    await dialog(ipad).waitFor({ state: "detached" })
    await ipad.setViewportSize({ width: 820, height: 1180 })
    await installTestCamera(ipad, samples[0].isbn, 1080)
    await button(ipad, "记一本").tap()
    await screenshot(ipad, "ipad-reading-choices-portrait")
    await verifyEntryChoices(ipad)
    checks.push(
      "Order and manual entry stay side by side without overflow on desktop, narrow screens and both iPad orientations",
    )
    await button(ipad, /手工创建/).tap()
    await button(ipad, "扫码或识别条码照片").tap()
    await waitForPreview(ipad)
    await screenshot(ipad, "ipad-reading-camera")
    await button(ipad, "关闭扫描 ISBN 条码").tap()
    await ipad.waitForFunction(() => window.testTrack.readyState === "ended")
    assert.equal(await field(ipad, "ISBN").inputValue(), "")
    await button(ipad, "扫码或识别条码照片").tap()
    await waitForPreview(ipad)
    await ipad.evaluate(() => {
      window.readyToRead = true
    })
    await ipad.waitForFunction(() => window.testTrack.readyState === "ended")
    await button(ipad, "更换封面").waitFor()
    assert.equal(await field(ipad, "ISBN").inputValue(), samples[0].isbn)
    assert.equal(await field(ipad, "书名").inputValue(), samples[0].title)
    assert.equal(await field(ipad, "字数").inputValue(), "59000")
    const scanAgain = async (book) => {
      await installTestCamera(ipad, book.isbn, 1080)
      await button(ipad, "扫码或识别条码照片").tap()
      await waitForPreview(ipad)
      await ipad.evaluate(() => {
        window.readyToRead = true
      })
      await ipad.waitForFunction(() => window.testTrack.readyState === "ended")
      await ipad.waitForFunction((title) => {
        const input = document.querySelector(".zrd-edit-title input")
        return input?.value === title && !input.matches(":disabled")
      }, book.title)
      assert.equal(await field(ipad, "ISBN").inputValue(), book.isbn)
      assert.equal(await field(ipad, "字数").inputValue(), book.words?.toString() ?? "")
      assert.equal(await field(ipad, "读完日期").inputValue(), date)
      assert.equal(await dialog(ipad).locator(".zrd-note, .zrd-review, .zrd-error").count(), 0)
    }
    await field(ipad, "读完日期").fill(date)
    await field(ipad, "书名").fill("从零开始做运营（上册）")
    await field(ipad, "字数").fill("12345")
    await button(ipad, "预览封面").tap()
    await scanAgain(rescan)
    await button(ipad, "上传封面").waitFor()
    assert.equal(await button(ipad, "收起封面").count(), 0)
    await screenshot(ipad, "ipad-rescan-missing-words")
    await button(ipad, "保存 1 本").tap()
    await verifyToast(ipad, "请填写字数")
    checks.push(
      "Rescanning replaces an edited title, volume, cover and word count, keeps the finish date and leaves missing words silent until save",
    )
    await scanAgain(samples[2])
    await button(ipad, "更换封面").waitFor()
    await button(ipad, "移除封面").tap()
    await field(ipad, "书名").fill("人工修改的书名")
    await field(ipad, "字数").fill("22222")
    await scanAgain(samples[2])
    await button(ipad, "更换封面").waitFor()
    checks.push(
      "A repeated barcode restores the catalog cover, title and words even after manual edits and explicit cover removal",
    )
    await field(ipad, "ISBN").fill(rescan.isbn)
    await button(ipad, "查找书目").tap()
    await button(ipad, "上传封面").waitFor()
    await button(ipad, "查找书目").waitFor()
    await ipad.waitForFunction(() => !document.querySelector(".zrd-editor").disabled)
    assert.equal(await field(ipad, "书名").inputValue(), rescan.title)
    assert.equal(await field(ipad, "字数").inputValue(), "")
    assert.equal(await dialog(ipad).locator(".zrd-note").count(), 0)
    checks.push(
      "Looking up a changed ISBN after a scan also replaces stale fields without a mismatch or missing-count note",
    )
    await button(ipad, "关闭确认阅读记录").tap()
    await button(ipad, "放弃录入").tap()
    await dialog(ipad).waitFor({ state: "detached" })
    checks.push(
      "WebKit releases a cancelled portrait preview, reopens, decodes the generated video and fills book details",
    )
    await button(ipad, "记一本").tap()
    await button(ipad, /手工创建/).tap()
    await ipad.evaluate(() => {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined })
    })
    const [chooser] = await Promise.all([
      ipad.waitForEvent("filechooser"),
      button(ipad, "扫码或识别条码照片").tap(),
    ])
    assert.equal(await chooser.element().getAttribute("capture"), "environment")
    assert.equal(await chooser.element().getAttribute("accept"), "image/*")
    await chooser.setFiles(coverFile)
    await dialog(ipad)
      .getByText(/未识别到 ISBN/)
      .waitFor()
    const [retry] = await Promise.all([
      ipad.waitForEvent("filechooser"),
      button(ipad, "拍摄条码").tap(),
    ])
    assert.equal(await retry.element().getAttribute("capture"), "environment")
    await retry.setFiles(await barcode(ipad, "9787574716186"))
    await verifyToast(ipad, /小花生未找到匹配的书目/)
    assert.equal(await field(ipad, "ISBN").inputValue(), "9787574716186")
    checks.push(
      "With no live camera API, a single iPad tap requests rear-camera capture and an unreadable image can be retried for ISBN lookup",
    )
    checks.push(
      "WebKit uses the native required date, reads the saved cover, moves dates, edits, deletes and retains unmatched ISBNs",
    )
    for (const title of ["同号分册（上册）", "同号分册 下册"]) {
      await field(ipad, "字数").fill("20000")
      await field(ipad, "上传封面").setInputFiles(coverFile)
      await button(ipad, "更换封面").waitFor()
      if (title.endsWith("下册")) {
        await field(ipad, "书名").fill("同号分册")
        await button(ipad, "保存 1 本").tap()
        await verifyToast(ipad, /同一 ISBN 有多册/)
      }
      await field(ipad, "书名").fill(title)
      await button(ipad, "保存 1 本").tap()
      await dialog(ipad).waitFor({ state: "detached" })
      if (title.includes("上册")) {
        await button(ipad, "记一本").tap()
        await button(ipad, /手工创建/).tap()
        await field(ipad, "ISBN").fill("9787574716186")
      }
    }
    await timeline(ipad)
      .locator(".zrd-copy")
      .getByText("同号分册（上册）", { exact: true })
      .waitFor()
    await timeline(ipad).locator(".zrd-copy").getByText("同号分册 下册", { exact: true }).waitFor()
    checks.push("Shared ISBN volumes must be named before they can count as separate books")
  } catch (error) {
    if (ipad) await screenshot(ipad, "ipad-reading-failure")
    await screenshot(page, "reading-failure")
    console.error((await page.locator(".zrd-dialog").allTextContents()).join(" ").slice(-360))
    throw error
  } finally {
    await tablet?.close()
    await page.close()
  }
}
