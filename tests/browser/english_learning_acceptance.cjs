/* Actual parent loader and installed English learning plugin with a disposable database. */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { chromium, webkit } = require("playwright")

async function checkSentencePagination(page, dir) {
  await page.locator("main").evaluate((sheet) => {
    const dialogue = sheet.querySelector(".dialogue")
    const numberedLines = [...dialogue.children].filter((line) =>
      line.textContent.startsWith("Line "),
    )
    const shortCard = sheet.querySelector(".translation").closest("article")
    function makeCard(lines) {
      const card = document.createElement("article")
      const source = dialogue.cloneNode(false)
      source.append(...lines)
      card.append(source)
      return card
    }
    sheet.replaceChildren(
      shortCard,
      makeCard(numberedLines.slice(0, 10)),
      makeCard(numberedLines.slice(10, 31)),
      makeCard(numberedLines.slice(31)),
    )
  })

  const pdf = await page.pdf({
    path: path.join(dir, "sentence-pagination.pdf"),
    preferCSSPageSize: true,
  })
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  const document = await getDocument({ data: new Uint8Array(pdf) }).promise
  try {
    const numberedLinesByPage = []
    for (let number = 1; number <= document.numPages; number++) {
      const sheet = await document.getPage(number)
      const { items } = await sheet.getTextContent()
      const text = items.map((item) => item.str).join(" ")
      if (number === 1) assert.match(text, /What color is it\? It's red\./)
      numberedLinesByPage.push(
        [...text.matchAll(/\bLine\s+(\d+)\b/g)].map((match) => Number(match[1])),
      )
    }
    const [shortCards, mediumCard, ...longCard] = numberedLinesByPage
    const numbers = (first, last) =>
      Array.from({ length: last - first + 1 }, (_, index) => first + index)
    assert.deepEqual(shortCards, numbers(1, 10))
    assert.deepEqual(mediumCard, numbers(11, 31))
    assert.equal(longCard.length, 2)
    assert.ok(longCard.every((sheet) => sheet.length > 0))
    assert.deepEqual(longCard.flat(), numbers(32, 66))
  } finally {
    await document.destroy()
  }
}

async function main() {
  const config = JSON.parse(fs.readFileSync(0, "utf8"))
  assert.equal(new URL(config.origin).hostname, "127.0.0.1")
  const tablet = process.env.TOUCH_BROWSER === "webkit"
  const browser = await (tablet ? webkit : chromium).launch()
  try {
    const context = await browser.newContext({
      viewport: tablet ? { width: 1024, height: 768 } : { width: 1630, height: 891 },
      hasTouch: tablet,
      acceptDownloads: true,
    })
    await context.addCookies([{ name: "lele_parent", value: config.cookie, url: config.origin }])
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    // Model the iPad keyboard reducing the visual viewport without resizing the layout viewport.
    await page.addInitScript(() => {
      const viewport = window.visualViewport
      const prototype = Object.getPrototypeOf(viewport)
      const nativeHeight = Object.getOwnPropertyDescriptor(prototype, "height").get
      const nativeTop = Object.getOwnPropertyDescriptor(prototype, "offsetTop").get
      let keyboard
      Object.defineProperties(viewport, {
        height: { get: () => keyboard?.height ?? nativeHeight.call(viewport) },
        offsetTop: { get: () => keyboard?.offsetTop ?? nativeTop.call(viewport) },
      })
      Object.defineProperty(window, "visualViewport", { value: viewport })
      window.setTestKeyboard = (bounds) => {
        keyboard = bounds
        viewport.dispatchEvent(new Event("resize"))
      }
    })
    const errors = []
    const routes = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
      const endpoint = new URL(request.url()).pathname.split("/english-learning/runtime/")[1]
      if (endpoint) routes.push(endpoint)
    })

    const dir = path.resolve("output/playwright/english-wordbook", tablet ? "webkit" : ".")
    fs.mkdirSync(dir, { recursive: true })
    const app = page.locator(".eng-app")
    const button = (name) => app.getByRole("button", { name, exact: true })
    const input = (name) => app.getByLabel(name, { exact: true })
    const wordStatus = (source) => app.getByRole("radiogroup", { name: `状态 ${source}`, exact: true })
    const statusChoice = (group, name) => group.getByRole("radio", { name, exact: true })
    const title = (name) => app.getByRole("heading", { name, exact: true })
    const center = (box) => box.y + box.height / 2
    async function checkWorkspace() {
      const mount = page.locator(".plugin-mount.english-learning-ui")
      assert.deepEqual(await app.boundingBox(), await mount.boundingBox())
      assert.equal(
        await app.evaluate((element) => getComputedStyle(element).backgroundColor),
        "rgb(255, 255, 255)",
      )
    }
    async function checkHeader(label, name) {
      await title(name).waitFor()
      const backButton = button(label)
      const back = await backButton.boundingBox()
      const heading = await title(name).boundingBox()
      assert.ok(back.x < heading.x && Math.abs(center(back) - center(heading)) < 4)
      assert.equal(back.width, back.height)
      assert.equal(
        await backButton.evaluate((element) => getComputedStyle(element).borderRadius),
        "50%",
      )
    }
    async function choose(menu, action) {
      await button(menu).click()
      await page.getByRole("menuitem", { name: action, exact: true }).click()
    }
    async function waitForStatus(source, status) {
      await wordStatus(source)
        .getByRole("radio", { name: status, exact: true, checked: true, disabled: false })
        .waitFor()
    }
    async function checkStatusChoices(group, names, lineLengths) {
      const choices = await group.getByRole("radio").evaluateAll((radios) =>
        radios.map((radio) => ({
          name: radio.labels[0].textContent.trim(),
          top: radio.getBoundingClientRect().top,
          width: radio.getBoundingClientRect().width,
        })),
      )
      assert.deepEqual(choices.map(({ name }) => name), names)
      assert.ok(choices.every(({ width }) => width > 0))
      const lines = new Map()
      for (const { top } of choices) lines.set(top, (lines.get(top) ?? 0) + 1)
      assert.deepEqual([...lines.values()], lineLengths)
      assert.equal(await group.getByRole("radio", { checked: true }).count(), 1)
    }
    async function addSentence(source) {
      await button("录入句子").click()
      const dialog = page.getByRole("dialog", { name: "录入句子" })
      assert.equal(await dialog.getAttribute("aria-describedby"), null)
      assert.equal(await dialog.getByText("保存时会自动去掉空行", { exact: false }).count(), 0)
      await dialog.getByRole("textbox", { name: "文本内容" }).fill(source)
      await dialog.getByRole("button", { name: "保存句子" }).click()
      await dialog.waitFor({ state: "hidden" })
    }
    const nav = page.locator('[data-view="plugin:english-learning"]')
    await page.goto(config.origin + "/children/" + config.child)
    await nav.click()
    const cards = app.locator(".eng-home-card")
    await cards.first().waitFor()
    assert.equal(await cards.count(), 2)
    const artwork = cards.locator("img")
    assert.equal(await artwork.count(), 2)
    await artwork.evaluateAll((images) => Promise.all(images.map((image) => image.decode())))
    await checkWorkspace()
    const wordBook = app.getByRole("button", { name: /单词书/ })
    const sentenceBook = app.getByRole("button", { name: /句子练习/ })
    const wideWords = await wordBook.boundingBox()
    const wideSentences = await sentenceBook.boundingBox()
    assert.equal(wideWords.y, wideSentences.y)
    assert.ok(wideSentences.x > wideWords.x + wideWords.width)
    await page.screenshot({ path: path.join(dir, "home.png") })

    const originalViewport = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    await checkWorkspace()
    const narrowWords = await wordBook.boundingBox()
    const narrowSentences = await sentenceBook.boundingBox()
    assert.equal(narrowWords.x, narrowSentences.x)
    assert.ok(narrowSentences.y > narrowWords.y + narrowWords.height)
    await page.screenshot({ path: path.join(dir, "home-phone.png") })
    await page.setViewportSize(originalViewport)

    await wordBook.click()
    await checkHeader("返回英语学习", "单词书")
    const batStatus = wordStatus("bat")
    await waitForStatus("bat", "会写")
    for (const label of ["模型设置", "生成进度", "单词挑战", "查看字帖记录"]) {
      assert.equal(await app.getByRole("button", { name: new RegExp(label) }).count(), 0)
    }
    assert.equal(await button("生成字帖").isEnabled(), false)

    const dialog = page.getByRole("dialog", { name: "批量录入单词" })
    const saveWords = dialog.getByRole("button", { name: "保存单词", exact: true })
    const closeImport = dialog.getByRole("button", { name: "关闭", exact: true })
    const setKeyboard = async (bounds) => {
      await page.evaluate((bounds) => window.setTestKeyboard(bounds), bounds)
      await page.waitForFunction(
        (open) => {
          const root = document.documentElement
          return (
            root.hasAttribute("data-app-keyboard-open") === open &&
            root.style.getPropertyValue("--app-visible-height") === `${visualViewport.height}px`
          )
        },
        Boolean(bounds),
      )
    }
    async function checkImportButtons() {
      await dialog.evaluate((el) =>
        Promise.all(el.getAnimations().map((animation) => animation.finished)),
      )
      const frame = await dialog.boundingBox()
      const viewport = await page.evaluate(() => ({
        top: visualViewport.offsetTop,
        bottom: visualViewport.offsetTop + visualViewport.height,
      }))
      for (const control of [closeImport, saveWords]) {
        const box = await control.boundingBox()
        assert.ok(
          box.y >= Math.max(frame.y, viewport.top) - 1 &&
            box.y + box.height <= Math.min(frame.y + frame.height, viewport.bottom) + 1,
          `Import control must fit inside the dialog and above the keyboard: ${JSON.stringify({ box, frame, viewport })}`,
        )
      }
      assert.equal(await dialog.getByRole("button", { name: "取消", exact: true }).count(), 0)
    }

    const importBefore = routes.filter((route) => route === "wordbook-import").length
    await button("批量录入").click()
    await dialog.getByRole("textbox", { name: "英文单词" }).fill("unsaved word")
    await dialog.getByText("新增 1 · 重复 0", { exact: true }).waitFor()
    await setKeyboard({ height: 365, offsetTop: 18 })
    await checkImportButtons()
    const clippedInputHeight = await dialog.locator(".eng-import-body").evaluate((body) => {
      const input = body.querySelector("textarea")
      return input.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom
    })
    assert.ok(
      clippedInputHeight <= 1,
      `The iPad keyboard should leave the full input visible: ${clippedInputHeight}px clipped`,
    )
    await page.mouse.click(12, 50)
    assert.ok(await dialog.isVisible(), "A tap on the backdrop must keep the draft open")
    await setKeyboard({ height: 250, offsetTop: 18 })
    const scrolled = await dialog.locator(".eng-import-body").evaluate((body) => {
      body.scrollTop = body.scrollHeight
      return body.scrollTop
    })
    assert.ok(scrolled > 0, "In a short viewport, the form body can scroll")
    await checkImportButtons()
    await closeImport.click()
    await dialog.waitFor({ state: "hidden" })
    await setKeyboard(null)
    assert.equal(routes.filter((route) => route === "wordbook-import").length, importBefore)

    await button("批量录入").click()
    await dialog
      .getByRole("textbox", { name: "英文单词" })
      .fill("BAT\nred pencil\napple\nAPPLE\ndiscard")
    await dialog.getByText("新增 3 · 重复 2", { exact: true }).waitFor()
    await setKeyboard({ height: 365, offsetTop: 18 })
    await checkImportButtons()
    await saveWords.click()
    await dialog.waitFor({ state: "hidden" })
    await setKeyboard(null)
    await input("选中 apple").waitFor()
    const spellings = app.locator("tbody .elw-spelling")
    assert.deepEqual(await spellings.allTextContents(), ["red pencil", "apple", "discard", "bat"])
    const statuses = ["生词", "学习中", "会读", "会写"]
    for (const source of ["red pencil", "apple", "discard"]) await waitForStatus(source, "生词")
    await waitForStatus("bat", "会写")
    await checkStatusChoices(batStatus, statuses, [4])
    const printCount = (source) =>
      app
        .getByRole("row")
        .filter({ has: page.getByText(source, { exact: true }) })
        .locator(".elw-print-count")
    assert.ok(await app.getByRole("columnheader", { name: "打印次数", exact: true }).isVisible())
    assert.equal(await app.getByRole("columnheader", { name: "音标", exact: true }).count(), 0)
    assert.ok(await app.getByRole("columnheader", { name: "中文翻译", exact: true }).isVisible())
    const headerXs = async () =>
      page.evaluate(() =>
        [...document.querySelectorAll(".elw-table thead th")].map((th) =>
          Math.round(th.getBoundingClientRect().x),
        ),
      )
    const wordBox = async () =>
      page.evaluate(() => {
        const column = document
          .querySelector(".elw-table thead .elw-word-column")
          .getBoundingClientRect()
        const text = document
          .querySelector(".elw-table button.elw-spelling")
          .getBoundingClientRect()
        return {
          x: Math.round(column.x),
          width: Math.round(column.width),
          textX: Math.round(text.x),
        }
      })
    const rowHeights = async () =>
      page.evaluate(() =>
        [...document.querySelectorAll(".elw-table tbody tr")].map((row) =>
          Math.round(row.getBoundingClientRect().height),
        ),
      )
    const beforeHide = { xs: await headerXs(), word: await wordBox(), rows: await rowHeights() }
    await app.getByRole("switch", { name: "显示中文翻译" }).click()
    assert.equal(await app.getByRole("columnheader", { name: "中文翻译", exact: true }).count(), 0)
    assert.equal(await app.locator(".elw-gloss-text").count(), 0)
    const afterHide = { xs: await headerXs(), word: await wordBox(), rows: await rowHeights() }
    assert.deepEqual(afterHide.rows, beforeHide.rows, "no row may change height when the gloss column hides")
    assert.deepEqual(afterHide.xs, beforeHide.xs, "column positions should stay fixed")
    assert.deepEqual(afterHide.word, beforeHide.word, "word width and position should stay fixed")
    await app.getByRole("switch", { name: "显示中文翻译" }).click()
    assert.ok(await app.getByRole("columnheader", { name: "中文翻译", exact: true }).isVisible())
    assert.ok((await app.locator(".elw-gloss").count()) > 0)
    assert.equal(await printCount("bat").textContent(), "0")
    assert.equal(await printCount("apple").textContent(), "0")
    const appleStatus = wordStatus("apple")
    assert.equal(await app.getByRole("switch").count(), 1)
    assert.equal(await app.locator("tbody").getByRole("radiogroup").count(), 4)
    const workspace = await app.boundingBox()
    const table = await app.getByRole("table").boundingBox()
    assert.ok(table.width > workspace.width * 0.9, `Word book table width was ${table.width}px`)
    assert.ok(Math.abs(table.x - (await button("返回英语学习").boundingBox()).x) < 2)
    const wordColumn = await app.getByRole("columnheader", { name: "单词", exact: true }).boundingBox()
    const glossColumn = await app.getByRole("columnheader", { name: "中文翻译", exact: true }).boundingBox()
    const statusColumn = await app.getByRole("columnheader", { name: "状态", exact: true }).boundingBox()
    assert.ok(
      wordColumn.width <= table.width * 0.2 && wordColumn.width < statusColumn.width,
      `Word column ${wordColumn.width}px was too wide for the ${table.width}px table`,
    )
    assert.ok(glossColumn.width > wordColumn.width, "the translation should have room for phrases")
    assert.ok(
      glossColumn.width < table.width * (tablet ? 0.34 : 0.43),
      `Translation column ${glossColumn.width}px was too wide for the ${table.width}px table`,
    )
    const statusButtons = await appleStatus.getByRole("radio").all()
    for (const radio of statusButtons) {
      const { width } = await radio.boundingBox()
      assert.ok(width >= 52, `Desktop status choice hit area was only ${width}px wide`)
    }
    const searchBox = await app.locator(".elw-search").boundingBox()
    const statusFilter = app.getByRole("radiogroup", { name: "按状态筛选", exact: true })
    const filterChoices = ["全部", ...statuses]
    const filterBy = (name) => statusChoice(statusFilter, name).click()
    const filterBox = await statusFilter.boundingBox()
    assert.ok(
      Math.abs(center(searchBox) - center(filterBox)) < 6,
      `Search and filter alignment at ${center(searchBox)} and ${center(filterBox)}`,
    )
    await checkStatusChoices(statusFilter, filterChoices, [5])
    await statusChoice(statusFilter, "全部").press("ArrowRight")
    assert.ok(await statusChoice(statusFilter, "生词").isChecked())
    assert.deepEqual(await spellings.allTextContents(), ["red pencil", "apple", "discard"])
    await filterBy("会写")
    assert.deepEqual(await spellings.allTextContents(), ["bat"])

    const statusRoute = "**/english-learning/runtime/wordbook-mark"
    const savedFrom = routes.length
    let releaseSave
    const waitForRelease = new Promise((resolve) => {
      releaseSave = resolve
    })
    await page.route(
      statusRoute,
      async (route) => {
        await waitForRelease
        await route.continue()
      },
      { times: 1 },
    )
    try {
      await statusChoice(batStatus, "学习中").click()
      await batStatus.getByRole("radio", { name: "学习中", checked: true, disabled: true }).waitFor()
      assert.equal(await batStatus.getByRole("radio", { disabled: true }).count(), 4)
      assert.deepEqual(await spellings.allTextContents(), ["bat"])
      await filterBy("全部")
      await statusChoice(appleStatus, "会写").click()
      await waitForStatus("apple", "会写")
      await filterBy("会写")
      assert.deepEqual(await spellings.allTextContents(), ["apple", "bat"])
    } finally {
      releaseSave()
    }
    await batStatus.waitFor({ state: "hidden" })
    assert.deepEqual(await spellings.allTextContents(), ["apple"])
    await filterBy("学习中")
    assert.deepEqual(await spellings.allTextContents(), ["bat"])
    await input("全选当前结果").check()
    await statusChoice(batStatus, "会写").click()
    await batStatus.waitFor({ state: "hidden" })
    await filterBy("生词")
    assert.deepEqual(await spellings.allTextContents(), ["red pencil", "discard"])
    await statusChoice(wordStatus("red pencil"), "会读").click()
    await wordStatus("red pencil").waitFor({ state: "hidden" })
    assert.deepEqual(await spellings.allTextContents(), ["discard"])
    await filterBy("会读")
    assert.deepEqual(await spellings.allTextContents(), ["red pencil"])
    await filterBy("会写")
    await input("搜索单词").fill("App")
    assert.deepEqual(await spellings.allTextContents(), ["apple"])

    const failure = "测试：状态暂时无法保存"
    await page.route(
      statusRoute,
      (route) => route.fulfill({ status: 400, json: { error: failure } }),
      { times: 1 },
    )
    await statusChoice(appleStatus, "会读").click()
    await page.getByText(failure, { exact: true }).waitFor()
    await waitForStatus("apple", "会写")
    assert.deepEqual(
      routes.slice(savedFrom).filter((route) => route !== "wordbook"),
      Array(5).fill("wordbook-mark"),
    )
    await filterBy("全部")
    await input("选中 apple").check()
    await input("搜索单词").fill("")
    const wordActionStyle = await button("操作 apple").evaluate((node) => ({
      selected: node.closest("tr").dataset.selected,
      background: getComputedStyle(node).backgroundColor,
    }))
    assert.deepEqual(wordActionStyle, { selected: "true", background: "rgba(0, 0, 0, 0)" })
    await page.screenshot({ path: path.join(dir, "word-book.png") })
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await app.evaluate((element) => element.scrollWidth - element.clientWidth), 0)
    const mobileSearch = await app.locator(".elw-search").boundingBox()
    const mobileTable = await app.getByRole("table").boundingBox()
    assert.ok(Math.abs(mobileSearch.width - mobileTable.width) < 2)
    const mobileList = app.getByRole("region", { name: "单词列表", exact: true })
    assert.equal(await mobileList.evaluate((node) => node.scrollWidth - node.clientWidth), 0)
    await checkStatusChoices(statusFilter, filterChoices, [5])
    await checkStatusChoices(batStatus, statuses, [2, 2])
    const mobileHeights = await rowHeights()
    await app.getByRole("switch", { name: "显示中文翻译" }).click()
    assert.deepEqual(await rowHeights(), mobileHeights)
    await app.getByRole("switch", { name: "显示中文翻译" }).click()
    await filterBy("会读")
    await waitForStatus("red pencil", "会读")
    await filterBy("全部")
    const mobileFirstRow = await app.locator("tbody tr").first().boundingBox()
    assert.ok(
      mobileFirstRow.height < 130,
      `Mobile word row height was ${mobileFirstRow.height}px`,
    )
    await checkHeader("返回英语学习", "单词书")
    assert.ok((await button("返回英语学习").boundingBox()).width >= 44)
    await page.screenshot({ path: path.join(dir, "word-book-mobile.png") })
    await page.setViewportSize({ width: originalViewport.width, height: 380 })
    await input("搜索单词").fill("a")
    const wordList = app.getByRole("region", { name: "单词列表", exact: true })
    const fixedParts = [
      app.locator(".elw-heading"),
      app.locator(".elw-toolbar"),
      wordList.getByRole("columnheader", { name: "单词", exact: true }),
    ]
    const firstWordRow = wordList.locator("tbody tr").first()
    const top = (locator) => locator.evaluate((element) => element.getBoundingClientRect().top)
    const fixedTops = await Promise.all(fixedParts.map(top))
    const rowTop = await top(firstWordRow)
    const wordScroll = await wordList.evaluate((element) => {
      element.scrollTop = 55
      return element.scrollTop
    })
    assert.ok(wordScroll > 0, "Word rows should scroll within the word list")
    assert.deepEqual(await Promise.all(fixedParts.map(top)), fixedTops)
    assert.ok(Math.abs(rowTop - (await top(firstWordRow)) - wordScroll) <= 1)
    assert.equal(await app.evaluate((element) => element.scrollTop), 0)
    await page.locator('[data-view="calendar"]').click()
    await nav.click()
    assert.equal(await wordList.evaluate((element) => element.scrollTop), wordScroll)
    const previousLists = []
    for (let visit = 0; visit < 3; visit++) {
      previousLists.push(await wordList.evaluateHandle((element) => new WeakRef(element)))
      await button("生成字帖").click()
      await button("返回单词书").click()
      assert.equal(await wordList.evaluate((element) => element.scrollTop), wordScroll)
    }
    await page.requestGC()
    for (const list of previousLists) {
      assert.ok(
        await list.evaluate((ref) => !ref.deref()),
        "Detached word lists should be collected",
      )
      await list.dispose()
    }
    await button("生成字帖").click()
    await checkHeader("返回单词书", "字帖预览")
    assert.equal(await app.evaluate((element) => element.scrollTop), 0)
    await page.setViewportSize(originalViewport)
    await checkWorkspace()
    const preview = app.getByRole("img", { name: "字帖第 1 页", exact: true })
    const previewArea = app.locator(".elw-preview")
    const sheetWords = input("本次选词")
    await preview.evaluate((img) => img.decode())
    assert.equal(await sheetWords.inputValue(), "apple\nbat")
    const paper = await preview.boundingBox()
    assert.ok(Math.abs(paper.width / paper.height - 210 / 297) < 0.005)
    const frame = await app.boundingBox()
    const area = await previewArea.boundingBox()
    const bottomGap = frame.y + frame.height - area.y - area.height
    assert.ok(bottomGap > 0 && bottomGap <= 32, `Preview bottom gap was ${bottomGap}px`)
    assert.ok(paper.width > (area.height * 210) / 297, "Paper should be wider than fit-to-height")
    const printPage = page.frameLocator('iframe[title="字帖打印文档"]').locator("body")
    assert.match(await printPage.textContent(), /apple/)
    assert.match(await printPage.textContent(), /bat/)
    assert.doesNotMatch(await printPage.textContent(), /red pencil/)
    const gridPositions = await printPage
      .locator("svg g[stroke] > path")
      .evaluateAll((paths) =>
        paths.map((line) => Number(line.getAttribute("d").match(/^M\d+ ([\d.]+)H/)[1])),
      )
    assert.equal(gridPositions.length, 15 * 4)
    assert.ok(Math.abs(gridPositions[3] - gridPositions[0] - 35.2) < 0.001)
    assert.equal(gridPositions[4] - gridPositions[0], 50)
    async function downloadPdf(name) {
      const link = app.getByRole("link", { name: "下载 PDF", exact: true })
      await app.locator('a[download][href^="blob:"]').waitFor()
      const gotFile = page.waitForEvent("download")
      await link.click()
      const file = path.join(dir, name)
      await (await gotFile).saveAs(file)
      return fs.readFileSync(file, "ascii")
    }
    await page.screenshot({ path: path.join(dir, "print-preview.png") })
    await page.setViewportSize({ width: 390, height: 844 })
    const mobilePreview = await previewArea.boundingBox()
    const mobileTools = await app.locator(".elw-print-tools").boundingBox()
    assert.ok(mobileTools.y >= mobilePreview.y + mobilePreview.height)
    assert.equal(await app.evaluate((element) => element.scrollWidth - element.clientWidth), 0)
    await page.screenshot({ path: path.join(dir, "print-preview-mobile.png") })
    await page.setViewportSize(originalViewport)
    const handwritten = await downloadPdf("单词字帖-手写体.pdf")
    assert.match(handwritten, /^%PDF-1\.4/)
    assert.match(handwritten, /\/Subtype \/Type3 \/Name \/WorksheetHand\b/)
    const pdfGridPositions = [...handwritten.matchAll(/^\[[\d ]*\] 0 d [\d.]+ ([\d.]+) m /gm)].map(
      (match) => Number(match[1]),
    )
    assert.equal(pdfGridPositions.length, gridPositions.length)
    assert.ok(Math.abs(pdfGridPositions[0] - pdfGridPositions[3] - 35.2) < 0.001)
    assert.equal(pdfGridPositions[0] - pdfGridPositions[4], 50)
    const beforeEditSrc = await preview.getAttribute("src")

    await sheetWords.fill("")
    assert.equal(await preview.count(), 0)
    assert.ok(await button("打印字帖").isDisabled())
    assert.ok(await button("下载 PDF").isDisabled())
    await sheetWords.fill("paper plane\n无效词条")
    assert.equal(await sheetWords.getAttribute("aria-invalid"), "true")
    assert.ok(await button("打印字帖").isDisabled())
    await sheetWords.fill("\n  paper plane  \n\nre‑read\nwe’re ready\n")
    await printPage
      .locator("title")
      .filter({ hasText: /^paper plane$/ })
      .first()
      .waitFor({ state: "attached" })
    assert.doesNotMatch(await printPage.textContent(), /apple|bat/)
    assert.match(await printPage.textContent(), /we’re ready/)
    await preview.evaluate((img) => img.decode())
    assert.notEqual(await preview.getAttribute("src"), beforeEditSrc)
    const editedPdf = await downloadPdf("单词字帖-编辑.pdf")
    assert.match(editedPdf, /<706170657220706c616e65> Tj/)
    assert.match(editedPdf, /<72658d72656164> Tj/)
    assert.match(editedPdf, /<7765927265207265616479> Tj/)
    assert.doesNotMatch(editedPdf, /<6170706c65> Tj/)

    await sheetWords.fill("apple\nbat")
    await input("字体").selectOption("italic")
    const tracedBat = printPage
      .locator('g[transform]:has(use[href*="-italic-"])')
      .filter({ hasText: /^bat$/ })
      .first()
    await tracedBat.waitFor({ state: "attached" })
    const beforeBlankRows = await tracedBat.evaluate(
      (node) => node.transform.baseVal.getItem(0).matrix.f,
    )
    await input("练习空行").selectOption("4")
    await page.waitForFunction((previous) => {
      const frame = document.querySelector('iframe[title="字帖打印文档"]')
      return [
        ...(frame?.contentDocument?.querySelectorAll('g[transform]:has(use[href*="-italic-"])') ??
          []),
      ].some(
        (node) =>
          node.textContent === "bat" && node.transform.baseVal.getItem(0).matrix.f > previous,
      )
    }, beforeBlankRows)
    const previewBeforeColors = await preview.getAttribute("src")
    await button("字色 蓝色").click()
    await button("线格颜色 浅粉").click()
    await printPage.locator('g[stroke="#cf9bb2"]').waitFor({ state: "attached" })
    assert.equal(await tracedBat.getAttribute("fill"), "#2867a6")
    await preview.evaluate((img) => img.decode())
    assert.notEqual(await preview.getAttribute("src"), previewBeforeColors)
    const customized = await downloadPdf("单词字帖.pdf")
    assert.match(customized, /\/Subtype \/Type3 \/Name \/WorksheetHandItalic\b/)
    assert.match(customized, /0\.812 0\.608 0\.698 RG/)
    assert.match(customized, /0\.157 0\.404 0\.651 rg/)
    assert.equal(await button("打印字帖").isEnabled(), true)
    await input("字体").selectOption("shuyao")
    await printPage.locator('use[href*="-shuyao-"]').first().waitFor({ state: "attached" })
    const shuyao = await downloadPdf("单词字帖-舒窈.pdf")
    assert.match(shuyao, /\/Subtype \/Type3 \/Name \/WorksheetShuyao\b/)
    await input("字体").selectOption("italic")
    assert.ok(
      !routes.includes("wordbook-print"),
      "Preview and PDF downloads must leave counts unchanged",
    )
    await sheetWords.fill("APPLE\napple\nred pencil\nnew example")
    await printPage
      .locator("title")
      .filter({ hasText: /^new example$/ })
      .first()
      .waitFor({ state: "attached" })
    const wordPrintFrame = app.locator('iframe[title="字帖打印文档"]')
    await wordPrintFrame.evaluate((frame) => {
      frame.contentWindow.print = () => {
        frame.dataset.printInvocations = String(Number(frame.dataset.printInvocations ?? 0) + 1)
      }
    })
    let firstPrintOperation
    await page.route(
      "**/english-learning/runtime/wordbook-print",
      async (route) => {
        firstPrintOperation = route.request().postDataJSON().operationId
        const response = await route.fetch()
        assert.deepEqual((await response.json()).data, { recorded: 2 })
        await route.abort("failed")
      },
      { times: 1 },
    )
    await button("打印字帖").click()
    const retryPrintRecord = button("重试计数")
    await retryPrintRecord.waitFor()
    const recordResponse = () =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith("/english-learning/runtime/wordbook-print") && response.ok(),
      )
    const retryResponse = recordResponse()
    await retryPrintRecord.click()
    const confirmed = await retryResponse
    assert.equal(confirmed.request().postDataJSON().operationId, firstPrintOperation)
    assert.equal(await wordPrintFrame.getAttribute("data-print-invocations"), "1")

    const secondResponse = recordResponse()
    await button("打印字帖").click()
    assert.notEqual(
      (await secondResponse).request().postDataJSON().operationId,
      firstPrintOperation,
    )
    assert.equal(await wordPrintFrame.getAttribute("data-print-invocations"), "2")
    await page.setViewportSize({ width: originalViewport.width, height: 380 })
    await button("返回单词书").click()
    assert.equal(await wordList.evaluate((element) => element.scrollTop), wordScroll)
    assert.equal(await input("搜索单词").inputValue(), "a")
    await page.setViewportSize(originalViewport)
    await input("搜索单词").fill("")
    await printCount("apple").filter({ hasText: /^2$/ }).waitFor()
    assert.equal(await printCount("red pencil").textContent(), "2")
    assert.equal(await printCount("bat").textContent(), "0")
    assert.ok(await input("选中 bat").isChecked())
    assert.ok(await input("选中 apple").isChecked())
    await button("生成字帖").click()
    assert.equal(await input("字体").inputValue(), "italic")
    assert.equal(await input("练习空行").inputValue(), "4")
    await button("返回单词书").click()

    await input("全选当前结果").check()
    await button("生成字帖").click()
    if (!tablet) await page.setViewportSize({ width: 1158, height: 891 })
    const pageViewport = app.getByRole("region", { name: "字帖页面预览", exact: true })
    const paperSheets = pageViewport.locator(".elw-paper")
    await preview.evaluate((img) => img.decode())
    assert.equal(await app.locator(".elw-pager").count(), 0)
    assert.equal(await paperSheets.count(), 2)
    const firstSheet = await paperSheets.first().boundingBox()
    const secondSheet = await paperSheets.nth(1).boundingBox()
    const sheetStep = secondSheet.y - firstSheet.y
    assert.ok(sheetStep > firstSheet.height)
    const zoomIn = button("放大预览")
    const zoomOut = button("缩小预览")
    const [plusBox, minusBox] = await Promise.all([zoomIn.boundingBox(), zoomOut.boundingBox()])
    assert.equal(plusBox.x, minusBox.x)
    assert.ok(minusBox.y >= plusBox.y + plusBox.height - 1)
    assert.ok(plusBox.x > firstSheet.x + firstSheet.width)
    const anchored = [zoomIn, app.locator(".elw-print-tools")]
    const anchoredTops = await Promise.all(anchored.map(top))
    await pageViewport.evaluate((element, scroll) => element.scrollTo(0, scroll), sheetStep * 0.9)
    const pageTwo = app.getByRole("img", { name: "字帖第 2 页", exact: true })
    await pageTwo.evaluate((img) => img.decode())
    const scrollBeforeZoom = await pageViewport.evaluate((element) => element.scrollTop)
    assert.ok(scrollBeforeZoom > firstSheet.height * 0.5)
    assert.ok((await top(paperSheets.nth(1))) < secondSheet.y)
    assert.deepEqual(await Promise.all(anchored.map(top)), anchoredTops)
    assert.equal(await app.evaluate((element) => element.scrollTop), 0)
    await page.screenshot({ path: path.join(dir, "print-preview-continuous.png") })

    const pdfLink = app.getByRole("link", { name: "下载 PDF", exact: true })
    const beforeZoomPdf = await pdfLink.getAttribute("href")
    await zoomIn.click()
    const zoomedFirst = await paperSheets.first().boundingBox()
    const zoomedSecond = await paperSheets.nth(1).boundingBox()
    const zoomedStep = zoomedSecond.y - zoomedFirst.y
    assert.ok(zoomedFirst.width > firstSheet.width * 1.1)
    assert.ok(Math.abs(zoomedFirst.width / zoomedFirst.height - 210 / 297) < 0.005)
    assert.ok(await pageViewport.evaluate((element) => element.scrollWidth > element.clientWidth))
    const afterZoomScroll = await pageViewport.evaluate((element) => element.scrollTop)
    assert.ok(
      Math.abs(scrollBeforeZoom / sheetStep - afterZoomScroll / zoomedStep) < 0.02,
      "Zoom should preserve the reading position",
    )
    assert.equal(await pdfLink.getAttribute("href"), beforeZoomPdf)
    await zoomOut.click()
    assert.ok(Math.abs((await paperSheets.first().boundingBox()).width - firstSheet.width) < 2)
    assert.match(await downloadPdf("单词字帖-多页.pdf"), /\/Type \/Pages \/Count 2\b/)

    await page.setViewportSize({ width: 390, height: 844 })
    const viewportBox = await pageViewport.boundingBox()
    const toolsBox = await app.locator(".elw-print-tools").boundingBox()
    assert.ok(viewportBox.height < firstSheet.height + secondSheet.height)
    assert.ok(
      toolsBox.y >= (await previewArea.boundingBox()).y + (await previewArea.boundingBox()).height,
    )
    await pageViewport.evaluate((element) => element.scrollTo(0, element.scrollHeight))
    await pageTwo.evaluate((img) => img.decode())
    await input("练习空行").selectOption("2")
    await preview.evaluate((img) => img.decode())
    assert.equal(await paperSheets.count(), 1)
    assert.equal(await pageViewport.evaluate((element) => element.scrollTop), 0)
    await page.setViewportSize(originalViewport)
    await button("返回单词书").click()

    await choose("操作 apple", "修改")
    const editWord = page.getByRole("dialog", { name: "修改单词" })
    const wordText = editWord.getByRole("textbox", { name: "英文单词" })
    assert.equal(await wordText.inputValue(), "apple")
    await wordText.fill("red pencil")
    await editWord.getByRole("button", { name: "保存单词" }).click()
    await editWord.getByRole("alert").getByText("学习本中已经有这一条。").waitFor()
    await wordText.fill("green apple")
    await editWord.getByRole("button", { name: "保存单词" }).click()
    await editWord.waitFor({ state: "hidden" })
    assert.ok(await input("选中 green apple").isChecked())

    await input("选中 discard").check()
    await choose("操作 discard", "删除")
    const deleteWord = page.getByRole("alertdialog", { name: "删除单词？" })
    await deleteWord.getByRole("button", { name: "取消" }).click()
    await deleteWord.waitFor({ state: "hidden" })
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("aria-label") === "操作 discard",
    )
    assert.ok(await input("选中 discard").isChecked())
    await choose("操作 discard", "删除")
    await deleteWord.getByRole("button", { name: "确认删除" }).click()
    await deleteWord.waitFor({ state: "hidden" })
    assert.equal(await input("选中 discard").count(), 0)
    assert.ok(await input("选中 green apple").isChecked())

    await page.reload()
    await nav.click()
    await wordBook.click()
    await waitForStatus("bat", "会写")
    await waitForStatus("red pencil", "会读")
    await waitForStatus("green apple", "会写")
    assert.equal(await wordStatus("discard").count(), 0)
    assert.deepEqual(await spellings.allTextContents(), ["red pencil", "green apple", "bat"])
    assert.equal(await printCount("green apple").textContent(), "2")
    assert.equal(await printCount("red pencil").textContent(), "2")
    assert.equal(await printCount("bat").textContent(), "0")
    await button("返回英语学习").click()
    await sentenceBook.click()
    await checkHeader("返回英语学习", "句子练习")
    const sentenceCards = app.locator(".eng-sentence-tile")
    const sentenceCard = (text) => sentenceCards.filter({ hasText: text })
    const originalOf = (card) => card.locator(".eng-sentence-text")
    const markOf = (card) => card.getByRole("radiogroup", { name: "学习标记" })
    const markChoice = (card, name) => markOf(card).getByRole("radio", { name, exact: true })
    const markStyle = (card, name) =>
      markChoice(card, name).evaluate((radio) => {
        const { color, backgroundColor } = getComputedStyle(radio.labels[0])
        return { color, backgroundColor, dotColor: getComputedStyle(radio).borderColor }
      })
    const practiceButton = (card, count) =>
      card.getByRole("button", { name: `已练习 ${count} 次`, exact: true })
    const practiceTime = (card) => card.locator(".eng-sentence-practice-time time")
    const dialogue = sentenceCard("What color is it? It's red.")
    const original = originalOf(dialogue)
    assert.equal(await original.textContent(), "What color is it? It's red.")
    assert.equal(await original.locator("strong").count(), 0)
    assert.equal(
      await dialogue.locator(".eng-sentence-translation").textContent(),
      "它是什么颜色？\n它是红色的。",
    )
    assert.ok(await practiceButton(dialogue, 0).isVisible())
    assert.equal(await practiceTime(dialogue).count(), 0)
    assert.equal(
      await dialogue
        .locator("button.eng-entry-menu")
        .evaluate((node) => getComputedStyle(node).backgroundColor),
      "rgba(0, 0, 0, 0)",
    )
    await original.click()
    assert.ok(await title("句子练习").isVisible())
    assert.equal(await title("句子卡").count(), 0)
    assert.equal(await button("开始练习").count(), 0)

    const singleSentence = "  This is my book.  "
    await addSentence(`\n\t\n${singleSentence}\n  \n`)
    const singleCard = sentenceCard("This is my book.")
    await singleCard.waitFor()
    assert.equal(await originalOf(singleCard).textContent(), singleSentence)
    assert.equal(
      await singleCard.locator("button.eng-entry-menu").getAttribute("aria-label"),
      "操作 This is my book.",
    )
    assert.equal(await sentenceCards.count(), 2)
    await practiceButton(singleCard, 0).click()
    await practiceButton(singleCard, 1).waitFor()
    const firstPracticeAt = await practiceTime(singleCard).getAttribute("datetime")
    assert.ok(Number.isFinite(Date.parse(firstPracticeAt)))

    let secondPracticeAt
    await page.route(
      "**/english-learning/runtime/sentence-practice",
      async (route) => {
        // Commit the practice at the real endpoint, then lose its response at the browser.
        const response = await route.fetch()
        const result = await response.json()
        assert.equal(result.data.practiced, 2)
        secondPracticeAt = result.data.lastPracticedAt
        await route.abort("failed")
      },
      { times: 1 },
    )
    await practiceButton(singleCard, 1).click()
    await singleCard.getByRole("button", { name: "重试记录 1 次", exact: true }).click()
    await practiceButton(singleCard, 2).waitFor()
    assert.equal(await practiceTime(singleCard).getAttribute("datetime"), secondPracticeAt)
    assert.ok(Date.parse(secondPracticeAt) > Date.parse(firstPracticeAt))
    assert.ok(await practiceButton(dialogue, 0).isVisible())
    assert.ok(await markChoice(singleCard, "待练习").isChecked())
    const sentenceSearch = input("搜索句子内容")
    const sentenceFilter = app.getByRole("radiogroup", { name: "按句子标记筛选" })
    const filterChoice = (name) => sentenceFilter.getByRole("radio", { name, exact: true })
    for (const [viewport, screenshot] of [
      [originalViewport, "sentence-cards.png"],
      [{ width: 390, height: 844 }, "sentence-cards-mobile.png"],
    ]) {
      await page.setViewportSize(viewport)
      await checkWorkspace()
      const grid = await app.locator(".eng-sentence-grid").boundingBox()
      const firstCard = await sentenceCards.nth(0).boundingBox()
      const secondCard = await sentenceCards.nth(1).boundingBox()
      assert.equal(firstCard.x, grid.x)
      assert.equal(secondCard.x, grid.x)
      assert.equal(firstCard.width, grid.width)
      assert.equal(secondCard.width, grid.width)
      assert.ok(secondCard.y >= firstCard.y + firstCard.height)
      assert.ok(grid.x + grid.width <= viewport.width)
      const searchBox = await app.locator(".eng-sentence-toolbar .elw-search").boundingBox()
      const filterBox = await sentenceFilter.boundingBox()
      assert.equal(filterBox.height, searchBox.height)
      if (viewport.width >= 700) assert.equal(filterBox.y, searchBox.y)
      if (viewport.width === 390) {
        assert.equal(filterBox.y, (await button("打印句子").boundingBox()).y)
      }
      const practiceLayout = await singleCard
        .locator(".eng-sentence-tile-footer")
        .evaluate((footer) => {
          const marks = footer.querySelector(".eng-sentence-marks").getBoundingClientRect()
          const practice = footer
            .querySelector(".eng-sentence-practice-button")
            .getBoundingClientRect()
          const actions = footer.querySelector(".eng-sentence-footer-actions")
          return {
            divider: getComputedStyle(actions, "::before").content !== "none",
            gap: practice.left - marks.right,
            stacked: practice.top >= marks.bottom,
          }
        })
      assert.equal(practiceLayout.divider, viewport.width !== 390)
      assert.equal(practiceLayout.stacked, viewport.width === 390)
      if (practiceLayout.divider) assert.ok(practiceLayout.gap >= 24)
      for (const [group, names] of [
        [sentenceFilter, ["全部标记", "待练习", "需加强", "已学会"]],
        [markOf(singleCard), ["待练习", "需加强", "已学会"]],
      ]) {
        const options = await group.getByRole("radio").evaluateAll((radios) =>
          radios.map((radio) => {
            const label = radio.labels[0]
            const { left, right, top } = label.getBoundingClientRect()
            return { name: label.textContent, left, right, top }
          }),
        )
        assert.deepEqual(
          options.map((option) => option.name),
          names,
        )
        assert.ok(options.every((option) => option.top === options[0].top))
        assert.ok(
          options.every((option, index) => index === 0 || option.left >= options[index - 1].right),
        )
      }
      await page.screenshot({ path: path.join(dir, screenshot) })
    }
    await page.setViewportSize(originalViewport)
    assert.ok(await filterChoice("全部标记").isChecked())
    await sentenceSearch.fill("  WHAT   COLOR ")
    await singleCard.waitFor({ state: "hidden" })
    assert.ok(await dialogue.isVisible())
    assert.ok(await app.getByText("1 / 2 张卡", { exact: true }).isVisible())
    await sentenceSearch.fill("红色")
    assert.ok(await dialogue.isVisible())
    assert.equal(await sentenceCards.count(), 1)
    await filterChoice("已学会").check()
    await app.getByText("没有找到符合当前条件的句子卡。", { exact: true }).waitFor()
    assert.equal(await sentenceCards.count(), 0)
    await filterChoice("全部标记").check()
    await filterChoice("全部标记").press("ArrowRight")
    assert.ok(await filterChoice("待练习").isChecked())
    assert.equal(await sentenceFilter.getByRole("radio", { checked: true }).count(), 1)
    await dialogue.waitFor()

    await sentenceSearch.fill("")
    const markRoute = "**/english-learning/runtime/sentence-mark"
    const beforeMarks = routes.length
    const markFailure = "测试：句子标记暂时无法保存"
    let releaseMark
    const delayedMark = new Promise((resolve) => {
      releaseMark = resolve
    })
    // Keep interception active until both requests finish, including the delayed one.
    await page.route(markRoute, async (route) => {
      if (route.request().postDataJSON().mark === "已学会") {
        return route.fulfill({ status: 400, json: { error: markFailure } })
      }
      await delayedMark
      await route.continue()
    })
    try {
      await markChoice(singleCard, "需加强").check()
      assert.equal(await markOf(singleCard).getAttribute("aria-disabled"), "true")
      assert.equal(await markOf(dialogue).getAttribute("aria-disabled"), "false")
      await markChoice(dialogue, "已学会").click()
      await page.getByText(markFailure, { exact: true }).waitFor()
      assert.ok(await markChoice(dialogue, "待练习").isChecked())
      assert.ok(await markChoice(singleCard, "需加强").isChecked())
      assert.equal(await markOf(singleCard).getAttribute("aria-disabled"), "true")
    } finally {
      releaseMark()
    }
    await singleCard.waitFor({ state: "hidden" })
    await page.unroute(markRoute)
    assert.equal(await sentenceCards.count(), 1)
    assert.ok(await filterChoice("待练习").isChecked())
    await filterChoice("需加强").check()
    await singleCard.waitFor()
    assert.ok(await markChoice(singleCard, "需加强").isChecked())
    const practiceMarkStyle = await markStyle(singleCard, "需加强")
    assert.equal(await dialogue.count(), 0)
    await filterChoice("全部标记").check()
    await markChoice(singleCard, "需加强").press("ArrowRight")
    await singleCard.locator('.eng-sentence-marks[aria-disabled="false"]').waitFor()
    assert.ok(await markChoice(singleCard, "已学会").isChecked())
    assert.deepEqual(
      routes.slice(beforeMarks).filter((route) => route !== "wordbook"),
      Array(3).fill("sentence-mark"),
    )
    assert.deepEqual(await markStyle(singleCard, "已学会"), practiceMarkStyle)
    assert.ok(
      await markChoice(singleCard, "已学会").evaluate((node) => node === document.activeElement),
    )
    assert.ok(await markChoice(dialogue, "待练习").isChecked())
    await filterChoice("已学会").check()
    await singleCard.waitFor()
    assert.equal(await dialogue.count(), 0)
    await choose("操作 This is my book.", "修改")
    const editSentence = page.getByRole("dialog", { name: "修改句子" })
    const sentenceText = editSentence.getByRole("textbox", { name: "文本内容" })
    assert.equal(await sentenceText.inputValue(), singleSentence)
    await sentenceText.fill(config.pastedSentence)
    await editSentence.getByRole("button", { name: "保存句子" }).click()
    await editSentence.waitFor({ state: "hidden" })
    const editedCard = sentenceCard("I packed my notebook.")
    const editedOriginal = originalOf(editedCard)
    assert.ok(await markChoice(editedCard, "已学会").isChecked())
    assert.ok(await practiceButton(editedCard, 2).isVisible())
    assert.equal(await editedOriginal.textContent(), config.editedSentence)
    await sentenceSearch.fill(" I'LL  BRING ")
    assert.ok(await editedCard.isVisible())
    await sentenceSearch.fill("")
    assert.deepEqual(await editedOriginal.locator("strong").allTextContents(), ["  Mrs Friendly:", "Mr Very Friendly："])
    const paragraphs = editedOriginal.locator(".eng-sentence-paragraph")
    assert.equal(await paragraphs.count(), config.editedSentence.split("\n").length)
    assert.equal(
      await paragraphs.first().evaluate((node) => getComputedStyle(node).whiteSpace),
      "break-spaces",
    )
    const paragraphGap = await editedOriginal.evaluate((node) => {
      const [first, second] = node.children
      return second.getBoundingClientRect().top - first.getBoundingClientRect().bottom
    })
    assert.ok(paragraphGap >= 9 && paragraphGap <= 11)
    const typography = await editedOriginal.evaluate((node) => {
      const { fontFamily, fontSize, fontWeight, lineHeight } = getComputedStyle(node)
      const speakers = [...node.querySelectorAll(".eng-sentence-speaker")]
      const utterances = [...node.querySelectorAll(".eng-sentence-utterance")]
      const roleStyle = getComputedStyle(speakers[0])
      const dialogueStart = utterances[0].getBoundingClientRect().left
      const speakerEnds = speakers.map((label) => label.querySelector("strong").getBoundingClientRect().right)
      return {
        fontFamily,
        fontWeight,
        width: node.clientWidth,
        availableWidth: node.parentElement.clientWidth,
        lineHeightRatio: Number.parseFloat(lineHeight) / Number.parseFloat(fontSize),
        roleFontSize: Number.parseFloat(roleStyle.fontSize),
        fontSize: Number.parseFloat(fontSize),
        gutter: dialogueStart - node.getBoundingClientRect().left,
        speakersAligned: speakerEnds.every((end) => Math.abs(end - speakerEnds[0]) < 1),
        dialogueAligned: utterances.every((line) => Math.abs(line.getBoundingClientRect().left - dialogueStart) < 1),
        speakersFit: speakers.every((label) =>
          label.scrollWidth <= label.clientWidth + 1 && label.getBoundingClientRect().right < dialogueStart
        ),
      }
    })
    assert.match(typography.fontFamily, /Georgia/)
    assert.equal(typography.fontWeight, "400")
    assert.ok(typography.width < typography.availableWidth)
    assert.ok(typography.lineHeightRatio >= 1.6)
    assert.ok(typography.roleFontSize < typography.fontSize)
    assert.ok(typography.gutter > 112 && typography.dialogueAligned && typography.speakersFit, JSON.stringify(typography))
    assert.ok(typography.speakersAligned, JSON.stringify(typography))
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(
      await paragraphs.first().evaluate((node) => getComputedStyle(node).paddingInlineStart),
      "0px",
    )
    assert.equal(await app.evaluate((node) => node.scrollWidth - node.clientWidth), 0)
    assert.equal(await editedOriginal.evaluate((node) => node.scrollHeight - node.clientHeight), 0)
    const editedTextBox = await editedOriginal.boundingBox()
    const editedFooter = await editedCard.locator(".eng-sentence-tile-footer").boundingBox()
    assert.ok(editedFooter.y >= editedTextBox.y + editedTextBox.height)
    await page.screenshot({ path: path.join(dir, "sentence-long-card-mobile.png") })
    await page.setViewportSize(originalViewport)

    const firstPrintLine = "Batch print fixture."
    const longPrintText = [
      firstPrintLine,
      "Narrator: The class meets at the library.",
      "Leo: We brought the books we read over the weekend. I can show you the part of the story that made everyone laugh.",
    ]
    for (let line = 1; line <= 66; line += 1) {
      longPrintText.push(`Line ${line} <practice> & review.`)
    }
    await addSentence(longPrintText.join("\n"))
    const longCard = sentenceCard(firstPrintLine)
    const printSentence = button("打印句子")
    assert.ok(await printSentence.isDisabled())
    await sentenceSearch.fill("红色")
    const printChoice = dialogue.getByRole("checkbox")
    const uncheckedColor = await printChoice.evaluate(
      (node) => getComputedStyle(node).backgroundColor,
    )
    assert.notEqual(uncheckedColor, "rgb(255, 255, 255)")
    await printChoice.check()
    assert.notEqual(
      await printChoice.evaluate((node) => getComputedStyle(node).backgroundColor),
      uncheckedColor,
    )
    await sentenceSearch.fill(firstPrintLine)
    assert.equal(await dialogue.count(), 0)
    await longCard.getByRole("checkbox").check()
    await app.getByText("已选 2 张", { exact: true }).waitFor()
    await sentenceSearch.fill("")
    await filterChoice("已学会").check()
    assert.equal(await sentenceCards.count(), 1)
    assert.ok(await app.getByText("已选 2 张", { exact: true }).isVisible())
    await filterChoice("全部标记").check()
    assert.ok(await dialogue.getByRole("checkbox").isChecked())
    assert.equal(await editedCard.getByRole("checkbox").isChecked(), false)
    await app.evaluate((element) => (element.scrollTop = element.scrollHeight))
    assert.ok((await app.evaluate((element) => element.scrollTop)) > 0)
    const toolbarBox = await app.locator(".eng-sentence-toolbar").boundingBox()
    assert.ok(Math.abs(toolbarBox.y - (await app.boundingBox()).y) <= 1)

    const frameSelector = 'iframe[title="句子打印文档"]'
    const sentenceFrame = app.locator(frameSelector)
    const sentencePrintBody = page.frameLocator(frameSelector).locator("body")
    await app.getByRole("button", { name: "打印句子", exact: true, disabled: false }).waitFor()
    assert.equal(await sentencePrintBody.locator("article").count(), 2)
    const batchText = await sentencePrintBody.textContent()
    assert.match(batchText, /What color is it\? It's red\./)
    assert.match(batchText, /它是红色的。/)
    assert.match(batchText, /Line 66 <practice> & review\./)
    assert.doesNotMatch(batchText, /I packed my notebook/)
    assert.deepEqual(await sentencePrintBody.locator(".speaker").allTextContents(), [
      "Narrator: ",
      "Leo: ",
    ])
    assert.match(
      await sentencePrintBody
        .locator("article")
        .first()
        .evaluate((article) => getComputedStyle(article).breakInside),
      /^avoid(?:-page)?$/,
    )
    await sentenceFrame.evaluate((frame) => {
      frame.contentWindow.print = () => (frame.dataset.printInvoked = "true")
    })
    await printSentence.click()
    assert.equal(await sentenceFrame.getAttribute("data-print-invoked"), "true")

    if (!tablet) {
      const printPage = await context.newPage()
      try {
        await printPage.setContent(await sentenceFrame.getAttribute("srcdoc"))
        await printPage.pdf({
          path: path.join(dir, "sentence-batch-print.pdf"),
          preferCSSPageSize: true,
        })
        await checkSentencePagination(printPage, dir)
      } finally {
        await printPage.close()
      }
    }

    await button("清空").click()
    assert.ok(await printSentence.isDisabled())
    assert.equal(await sentenceFrame.count(), 0)
    assert.equal(await dialogue.getByRole("checkbox").isChecked(), false)
    assert.equal(await longCard.getByRole("checkbox").isChecked(), false)
    await longCard.getByRole("checkbox").check()
    await choose(`操作 ${firstPrintLine}`, "删除")
    const deleteSentence = page.getByRole("alertdialog", { name: "删除句子？" })
    await deleteSentence.getByRole("button", { name: "确认删除" }).click()
    await deleteSentence.waitFor({ state: "hidden" })
    await app.getByRole("heading", { name: "句子练习", exact: true }).waitFor()
    assert.equal(await longCard.count(), 0)
    assert.equal(await sentenceFrame.count(), 0)
    assert.ok(await printSentence.isDisabled())
    await page.reload()
    await nav.click()
    await sentenceBook.click()
    await practiceButton(editedCard, 2).waitFor()
    assert.equal(await practiceTime(editedCard).getAttribute("datetime"), secondPracticeAt)
    assert.deepEqual([...new Set(routes)].sort(), [
      "sentence-delete",
      "sentence-edit",
      "sentence-import",
      "sentence-mark",
      "sentence-practice",
      "sentences",
      "wordbook",
      "wordbook-delete",
      "wordbook-edit",
      "wordbook-import",
      "wordbook-mark",
      "wordbook-print",
    ])
    const longBook = Array.from({ length: 170 }, (_, index) => ({
      id: `sample-${index + 1}`,
      source: `sample word ${index + 1}`,
      gloss: "用于检查长列表滚动的中文释义。".repeat(4),
      mark: "生词",
      printed: 0,
      version: 1,
    }))
    await page.route("**/english-learning/runtime/wordbook", (route) =>
      route.fulfill({ json: { ok: true, data: { words: longBook, nextCursor: null } } }),
    )
    await page.route("**/english-learning/runtime/wordbook-detail", (route) =>
      route.fulfill({ json: { ok: true, data: { state: "missing", suggestions: [] } } }),
    )
    await page.setViewportSize(originalViewport)
    await page.reload()
    await nav.click()
    await wordBook.click()
    await waitForStatus("sample word 1", "生词")
    const mountedRows = wordList.locator("tbody tr[data-word-id]")
    const initialRows = await mountedRows.count()
    assert.ok(initialRows <= 56, `${initialRows} rows mounted at the start of a 170-word list`)
    assert.equal(await wordList.getByRole("table").getAttribute("aria-rowcount"), "171")
    await input("全选当前结果").check()
    await app.getByText("已选 170 个", { exact: true }).waitFor()
    const height = await wordList.evaluate((node) => node.scrollHeight)
    await wordList.evaluate(async (node) => {
      const distance = node.scrollHeight - node.clientHeight
      for (let step = 1; step <= 18; step++) {
        await new Promise((resolve) => requestAnimationFrame(resolve))
        node.scrollTop = distance * step / 18
      }
    })
    await waitForStatus("sample word 170", "生词")
    assert.equal(await wordStatus("sample word 1").count(), 0)
    assert.ok(await input("选中 sample word 170").isChecked())
    const bottomRows = await mountedRows.count()
    assert.ok(bottomRows <= 56, `${bottomRows} rows mounted at the end of a 170-word list`)
    const bottom = await wordList.evaluate((node) => ({
      height: node.scrollHeight,
      offset: node.scrollTop,
      remaining: node.scrollHeight - node.scrollTop - node.clientHeight,
    }))
    assert.equal(bottom.height, height)
    assert.ok(Math.abs(bottom.remaining) <= 1, "scrolling should reach the end of the word list")
    await button("sample word 170").click()
    await page.getByText("没有找到这个词条", { exact: true }).waitFor()
    await button("返回单词书").click()
    await waitForStatus("sample word 170", "生词")
    assert.equal(await wordList.evaluate((node) => node.scrollTop), bottom.offset)
    assert.ok(await button("sample word 170").evaluate((node) => node === document.activeElement))
    await page.setViewportSize({ width: 768, height: 1024 })
    await wordList.evaluate((node) => node.scrollTo(0, node.scrollHeight))
    await waitForStatus("sample word 170", "生词")
    assert.equal(await wordList.evaluate((node) => node.scrollWidth - node.clientWidth), 0)
    await input("搜索单词").fill("sample word 1")
    await waitForStatus("sample word 1", "生词")
    await app.getByText("82 / 170 个单词", { exact: true }).waitFor()
    await wordList.evaluate((node) => node.scrollTo(0, node.scrollHeight))
    await waitForStatus("sample word 169", "生词")
    console.log(`Long word list mounted ${initialRows} rows at the start and ${bottomRows} at the end of 170.`)

    // An exhausted ticket stays blank. Only the other two words should drive polling.
    let polls = 0
    let manualGloss = ""
    let imported = false
    const bookRoute = "**/english-learning/runtime/wordbook"
    await page.unroute(bookRoute)
    await page.route(bookRoute, (route) => {
      polls++
      const words = [
        { ...longBook[0], gloss: manualGloss },
        { ...longBook[1], ...(polls < 2 ? { gloss: "", glossPollAfter: 5 } : { gloss: "首次补全" }) },
        { ...longBook[2], ...(polls < 3 ? { gloss: "", glossPollAfter: 35 } : { gloss: "重试成功" }) },
      ]
      if (imported) {
        words.push({
          ...longBook[3],
          ...(polls === 5 ? { gloss: "", glossPollAfter: 5 } : { gloss: "新词补全" }),
        })
      }
      return route.fulfill({ json: { ok: true, data: { words, nextCursor: null } } })
    })
    await page.clock.install()
    await page.setViewportSize(originalViewport)
    await page.reload()
    await nav.click()
    await wordBook.click()
    await waitForStatus("sample word 1", "生词")
    assert.equal(polls, 1)
    async function expectNoPoll() {
      // Wait for browser network events too, since the mock clock only advances JS timers.
      const unexpected = page.waitForRequest(bookRoute, { timeout: 500 }).catch((error) => {
        if (error.name !== "TimeoutError") throw error
      })
      await page.clock.fastForward(20000)
      assert.equal((await unexpected)?.url(), undefined)
    }
    await page.clock.fastForward(6000)
    await app.locator(".elw-gloss-text", { hasText: "首次补全" }).waitFor()
    await expectNoPoll()
    assert.equal(polls, 2, "do not refresh during retry backoff")
    await page.clock.fastForward(20000)
    await app.locator(".elw-gloss-text", { hasText: "重试成功" }).waitFor()
    await expectNoPoll()
    assert.equal(polls, 3, "a blank word with no pending work must not keep polling alive")

    await page.route("**/english-learning/runtime/wordbook-detail", (route) => {
      manualGloss = "手动查询成功"
      const data = {
        state: "matched", commonMeanings: [{ pos: "", zh: manualGloss }],
        phones: [], readings: [], senses: [], summaries: [], examples: [], forms: [], phrases: [],
      }
      return route.fulfill({ json: { ok: true, data } })
    })
    await button("sample word 1").click()
    await app.locator(".eld-summary", { hasText: "手动查询成功" }).waitFor()
    await button("返回单词书").click()
    await app.locator(".elw-gloss-text", { hasText: "手动查询成功" }).waitFor()
    assert.equal(polls, 4)
    await page.route("**/english-learning/runtime/wordbook-import", (route) => {
      imported = true
      return route.fulfill({ json: { ok: true, data: { created: 1, existing: 0 } } })
    })
    await button("批量录入").click()
    await dialog.getByRole("textbox", { name: "英文单词" }).fill("sample word 4")
    await dialog.getByRole("button", { name: "保存单词", exact: true }).click()
    await waitForStatus("sample word 4", "生词")
    await page.clock.fastForward(6000)
    await app.locator(".elw-gloss-text", { hasText: "新词补全" }).waitFor()
    assert.equal(polls, 6, "importing a word should restart polling")
    console.log("Gloss polling passed: backoff, stop, manual recovery and new import.")
    assert.deepEqual(errors, [])
    console.log(
      "English learning acceptance passed: word statuses, sentence filters, printing and pagination, editing, deletion, and A4 worksheets.",
    )
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
