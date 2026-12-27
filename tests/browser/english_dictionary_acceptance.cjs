/* Installed parent + private runtime. Synthetic responses by default, opt-in fixed live samples. */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { chromium, webkit } = require("playwright")

function silence() {
  const wave = Buffer.alloc(44 + 8000 * 4, 128)
  wave.write("RIFF", 0)
  wave.writeUInt32LE(wave.length - 8, 4)
  wave.write("WAVEfmt ", 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(8000, 24)
  wave.writeUInt32LE(8000, 28)
  wave.writeUInt16LE(1, 32)
  wave.writeUInt16LE(8, 34)
  wave.write("data", 36)
  wave.writeUInt32LE(wave.length - 44, 40)
  return wave
}

async function run() {
  const config = JSON.parse(fs.readFileSync(0, "utf8"))
  assert.equal(new URL(config.origin).hostname, "127.0.0.1")
  const touch = process.env.TOUCH_BROWSER === "webkit"
  const browser = await (touch ? webkit : chromium).launch()
  const dir = path.resolve(
    process.env.ENGLISH_DICTIONARY_OUTPUT || "output/playwright/dictionary",
    touch ? "webkit" : "chromium",
  )
  fs.mkdirSync(dir, { recursive: true })
  const wide = touch ? { width: 1024, height: 768 } : { width: 1440, height: 960 }
  const context = await browser.newContext({ viewport: wide, hasTouch: touch })
  await context.addCookies([{ name: "lele_parent", value: config.cookie, url: config.origin }])
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const app = page.locator(".eng-app")
  const meanings = app.locator(".eld-panel > .eld-meanings")
  const rows = meanings.locator(".eld-senses > li")
  const summary = app.locator(".eld-heading > .eld-summary")
  const remaining = app.locator(".eld-panel > .eld-remaining")
  const schoolSummary = app.locator(".eld-summary p").filter({ hasText: /学校/ }).first()
  const byButton = (name) => app.getByRole("button", { name, exact: true })
  const byTab = (name) => app.getByRole("tab", { name, exact: true })
  const rail = (name) => app.locator(".eld-page nav").getByRole("button", { name, exact: true })
  const shot = (name) => page.screenshot({ path: path.join(dir, name + ".png") })
  const errors = []
  const reads = []
  const sounds = []
  let failAudio = false
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("Failed to load resource"))
      errors.push(msg.text())
  })
  page.on("request", (req) => {
    if (req.url().endsWith("/runtime/wordbook-detail")) reads.push(req.postDataJSON())
    if (req.url().startsWith("https://dict.youdao.com/dictvoice?"))
      sounds.push(new URL(req.url()).searchParams)
  })
  await page.addInitScript(() => {
    window.audioEvents = []
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function (...args) {
      window.activeSound = this
      this.addEventListener("playing", () => window.audioEvents.push("playing"), { once: true })
      this.addEventListener("pause", () => window.audioEvents.push("pause"), { once: true })
      return play.apply(this, args)
    }
  })
  await page.route("https://dict.youdao.com/dictvoice**", (route) => {
    if (failAudio) return route.abort()
    if (config.live) return route.continue()
    return route.fulfill({ status: 200, contentType: "audio/wav", body: silence() })
  })
  const detailRoute = "**/english-learning/runtime/wordbook-detail"
  const illustrated = (data) => data.senses.filter((sense) => sense.examples.length)
  async function openWithAllMeanings(button) {
    const [response] = await Promise.all([page.waitForResponse(detailRoute), button.click()])
    const { data } = await response.json()
    await rows.first().waitFor()
    const withExamples = illustrated(data)
    assert.equal(await rows.count(), withExamples.length)
    assert.deepEqual(
      await rows.locator('p[lang="en"]').allTextContents(),
      withExamples.map((sense) => data.examples[sense.examples[0]].en),
    )
    assert.deepEqual(
      await rows.locator(".eld-number").allTextContents(),
      withExamples.length > 1 ? withExamples.map((_, i) => String(i + 1)) : [],
    )
    assert.equal(await meanings.getByRole("button", { name: /展开全部|收起/ }).count(), 0)
    return data
  }
  async function checkColumns() {
    const columns = await app
      .locator(".eld-forms dl")
      .evaluateAll((lists) =>
        lists.map((list) =>
          Array.from(list.querySelectorAll("dd"), (dd) => dd.getBoundingClientRect().x),
        ),
      )
    assert.equal(columns.length, 2)
    assert.ok(
      columns.every(
        (values) => values.length && values.every((x) => Math.abs(x - columns[0][0]) < 1),
      ),
    )
  }
  async function checkMore() {
    await byTab("更多用法").click()
    await app.getByText("英英释义", { exact: false }).first().waitFor()
    assert.equal(await app.locator(".eld-more .eld-tags").count(), 0)
    assert.equal(
      await app
        .locator(".eld-more")
        .getByText(/^(初中|高中|四级|六级|CET4|CET6|考研)$/)
        .count(),
      0,
    )
    assert.ok(await app.locator(".eld-more > details:first-child").isVisible())
    const summaries = await app.locator(".eld-more > details > summary").allTextContents()
    const at = (title) => summaries.findIndex((text) => text.startsWith(title))
    assert.ok(
      at("同近义词") >= 0 && at("同近义词") < at("英英释义"),
      `word links should precede glosses: ${summaries.join(" | ")}`,
    )
    assert.equal(
      summaries.filter((text) => text.startsWith("常用搭配")).length,
      0,
      `collocations should be gone: ${summaries.join(" | ")}`,
    )
    for (const title of ["专业释义", "网络释义"]) {
      assert.equal(
        summaries.filter((text) => text.startsWith(title)).length,
        0,
        `${title} should be gone: ${summaries.join(" | ")}`,
      )
    }
  }
  async function checkVoice(button, expected) {
    const count = await page.evaluate(
      () => window.audioEvents.filter((e) => e === "playing").length,
    )
    const previous = sounds.length
    await button.click()
    await page.waitForFunction(
      (before) => window.audioEvents.filter((e) => e === "playing").length > before,
      count,
    )
    assert.ok(sounds.length > previous)
    assert.deepEqual(Object.fromEntries(sounds.at(-1)), expected)
    assert.equal(await page.evaluate(() => window.activeSound.playbackRate), 1)
  }
  async function fits() {
    const dimensions = await app
      .locator(".eld-page")
      .evaluate((el) =>
        [el, ...el.querySelectorAll(".eld-entry,.eld-panel,.eld-tabs")].map((n) => [
          n.clientWidth,
          n.scrollWidth,
          n.clientHeight,
        ]),
      )
    for (const [width, content, height] of dimensions)
      assert.ok(content <= width + 1 && height > 0, JSON.stringify(dimensions))
    const heading = app.locator(".eld-heading")
    assert.equal(await heading.locator("button.eld-phone").count(), 2)
    const title = await heading.locator("h1").boundingBox()
    const phones = await heading.locator(".eld-phones").boundingBox()
    const narrow = await app.getByRole("combobox", { name: "切换单词" }).isVisible()
    assert.equal(
      await heading.locator("h1").evaluate((el) => getComputedStyle(el).fontSize),
      narrow ? "26px" : "28px",
    )
    assert.ok(
      await heading
        .locator("button.eld-phone")
        .evaluateAll((buttons) =>
          buttons.every((button) => button.getBoundingClientRect().height >= 44),
        ),
    )
    assert.ok(phones.y >= title.y + title.height - 1)
    assert.ok(Math.abs(phones.x - title.x) <= 1)
    assert.equal(await app.getByText("中文释义摘要", { exact: true }).count(), 0)
    const showDetails = (await rows.count()) > 0
    assert.ok(showDetails || (await summary.isVisible()))
    assert.equal(await meanings.count(), Number(showDetails))
    assert.deepEqual(
      await meanings.locator("h2").allTextContents(),
      showDetails ? ["释义与例句"] : [],
    )
    assert.equal(await meanings.locator("ol").count(), Number(showDetails))
    assert.equal(await meanings.locator("section").count(), 0)
    assert.equal(await meanings.locator("button[aria-expanded]").count(), 0)
    assert.equal(await app.getByText(/按音标分别试听|对应关系尚未确认/).count(), 0)
    assert.equal(await page.locator("vite-error-overlay").count(), 0)
    assert.equal(await app.getByRole("button", { name: /上一个|下一个/ }).count(), 0)
  }
  try {
    await page.goto(config.origin + "/children/" + config.child)
    await page.locator('[data-view="plugin:english-learning"]').click()
    await app.getByRole("button", { name: /单词书/ }).click()
    assert.ok((await page.title()).length > 0 && page.url().startsWith(config.origin))
    const rowFor = (name) =>
      app.locator("tbody tr").filter({ has: page.getByRole("button", { name, exact: true }) })
    assert.equal(
      await rowFor("school").locator(".elw-gloss").textContent(),
      "n. 学校；学院，系；学业，上课",
    )
    assert.equal(
      await rowFor("classroom").locator(".elw-gloss").textContent(),
      "n. 教室，课堂（教学环境）",
    )
    assert.equal(await rowFor("appple").locator(".elw-gloss").textContent(), "")
    await app.getByRole("switch", { name: "显示中文翻译" }).click()
    assert.equal(await app.locator(".elw-gloss").count(), 0)
    await app.getByRole("switch", { name: "显示中文翻译" }).click()
    const selected = app.getByLabel("选中 school", { exact: true })
    await selected.check()
    const school = await openWithAllMeanings(byButton("school"))
    await schoolSummary.waitFor()
    assert.deepEqual(await app.locator(".eld-tabs [role=tab]").allTextContents(), [
      "释义与发音",
      "词形与短语",
      "双语例句",
      "更多用法",
    ])
    const firstMeaning = summary.locator("p").first()
    assert.equal(await summary.locator("summary, h2, button").count(), 0)
    assert.ok(await firstMeaning.isVisible())
    assert.match(await firstMeaning.innerText(), /学校/)
    assert.equal(await app.locator(".eld-phones button").count(), 2)
    const positions = await app.locator(".eld-panel .eld-pos").allTextContents()
    assert.ok(new Set(positions).size >= 2)
    if (!config.live) {
      assert.equal(school.senses.length, 15)
      assert.deepEqual(await rows.locator("h3 .eld-pos").allTextContents(), ["n.", "n."])
      assert.deepEqual(await summary.locator(".eld-pos").allTextContents(), ["n."])
      assert.deepEqual(await summary.locator("p").allTextContents(), ["学校；学院，系；学业，上课"])
      assert.equal(await remaining.getByText(/^测试义项 /).count(), 11)
      assert.equal(await remaining.getByText("学校的", { exact: true }).count(), 1)
      assert.ok(school.tags.includes("CET4") && school.senses[0].tags.includes("考研"))
    }
    assert.equal(reads.length, 1)
    assert.deepEqual(Object.keys(reads[0]).sort(), ["id", "section", "version"])
    assert.equal(sounds.length, 0)
    await fits()
    await shot("school")
    await checkVoice(byButton("英音 skuːl"), { audio: "school", type: "1" })
    await checkVoice(byButton("美音 skuːl"), { audio: "school", type: "2" })
    await byTab("释义与发音").press("ArrowRight")
    await page.waitForFunction(
      () => window.activeSound.paused && !window.activeSound.hasAttribute("src"),
    )
    assert.equal(await byTab("词形与短语").getAttribute("aria-selected"), "true")
    assert.equal(await app.locator(".eld-forms dl > div").count(), config.live ? 25 : 2)
    await checkColumns()
    await shot("forms")
    await byTab("词形与短语").press("ArrowRight")
    assert.equal(await byTab("双语例句").getAttribute("aria-selected"), "true")
    assert.equal(await app.locator(".eld-examples .eld-numbered").count(), config.live ? 32 : 2)
    const example = app.locator(".eld-examples .eld-numbered > div").first()
    assert.deepEqual(
      await example
        .locator(":scope > p")
        .evaluateAll((lines) => lines.map((line) => getComputedStyle(line).fontSize)),
      ["15px", "14px"],
    )
    if (!config.live) {
      assert.deepEqual(
        await example.evaluate((el) => Array.from(el.children, (node) => node.tagName)),
        ["P", "P", "SMALL", "SMALL"],
      )
      const translation = await example.locator(".eld-sub").boundingBox()
      const note = await example.locator("small").first().boundingBox()
      assert.ok(note.y >= translation.y + translation.height - 1)
    }
    await shot("examples")
    assert.equal(reads.length, 1)
    await checkMore()
    assert.equal(await app.getByText("中文释义摘要", { exact: true }).count(), 0)
    assert.equal(await app.locator(".eld-panel .eld-summary, .eld-meanings").count(), 0)
    assert.equal(reads[1].section, "more")
    await shot("more")
    await byTab("释义与发音").click()
    assert.ok(await firstMeaning.isVisible())
    assert.equal(await rows.count(), illustrated(school).length)
    await byTab("更多用法").click()
    assert.equal(reads.length, 2)
    await byTab("释义与发音").click()
    for (const width of [834, 390, 320]) {
      await page.setViewportSize({ width, height: width === 834 ? 1112 : 844 })
      await fits()
      await shot("school-" + width)
      await byTab("词形与短语").click()
      await checkColumns()
      await byTab("释义与发音").click()
    }
    const mobileSelect = app.getByRole("combobox", { name: "切换单词" })
    await mobileSelect.selectOption({ label: "bass" })
    await app.getByRole("heading", { name: "bass", exact: true }).waitFor()
    await app.locator(".eld-reading").first().waitFor()
    assert.equal(await app.locator(".eld-reading").count(), 2)
    const fish = app.locator(".eld-brief, .eld-senses > li").filter({
      has: page.getByRole("button", { name: "鲈鱼 美音 bæs", exact: true }),
    })
    assert.match(await fish.locator("h3, :scope > p").first().innerText(), /鲈鱼/)
    await fits()
    await shot("bass-phone")
    await page.setViewportSize(wide)
    await shot("bass")
    await checkVoice(byButton("英音 beɪs; bæs"), { audio: "bass", type: "1" })
    await checkVoice(byButton("美音 beɪs; bæs"), { audio: "bass", type: "2" })
    for (const [accent, type] of [
      ["英音", "1"],
      ["美音", "2"],
    ]) {
      await checkVoice(byButton("低音、低音乐器 " + accent + " beɪs"), {
        audio: "bass",
        type,
        phonetic: "beɪs",
      })
      await checkVoice(byButton("鲈鱼 " + accent + " bæs"), {
        audio: "bass",
        type,
        phonetic: "bæs",
      })
    }
    await page.setViewportSize({ width: 1366, height: 1024 })
    await openWithAllMeanings(rail("man"))
    await fits()
    if (!config.live) {
      assert.deepEqual(await summary.locator("p").allTextContents(), ["成年男子，男人", "喂，嘿"])
      assert.deepEqual(await remaining.locator("p").allTextContents(), [
        "人类",
        "（不论性别的）人",
        "（男性；成年）工人",
        "棋子",
        "负责，操控（某物）",
      ])
    }
    const summaryLines = await summary
      .locator("p")
      .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()))
    assert.ok(
      summaryLines.length > 1 &&
        summaryLines.slice(1).every((rect, i) => rect.top >= summaryLines[i].bottom),
    )
    const insets = await app
      .locator(".eld-heading, .eld-tabs, .eld-panel")
      .evaluateAll((nodes) =>
        nodes.map((node) => [
          getComputedStyle(node).paddingLeft,
          getComputedStyle(node).paddingRight,
        ]),
      )
    assert.deepEqual(insets, Array(3).fill(["28px", "28px"]))
    const detailSearch = app.getByRole("searchbox", { name: "搜索单词" })
    if (touch) await detailSearch.tap()
    else await detailSearch.click()
    assert.deepEqual(
      await detailSearch.evaluate((input) => [
        document.activeElement === input,
        getComputedStyle(input).outlineStyle,
        getComputedStyle(input.parentElement).outlineStyle,
      ]),
      [true, "none", "none"],
    )
    await shot("man-ipad-search")
    await byTab("词形与短语").click()
    await checkColumns()
    await shot("man-ipad-forms")
    await page.setViewportSize({ width: 864, height: 852 })
    await rail("yellow").click()
    await checkMore()
    await shot("yellow-more")
    const record = await openWithAllMeanings(rail("record"))
    await rows.locator(".eld-reading").first().waitFor()
    await fits()
    await shot("record")
    assert.equal(await rows.locator(".eld-phone").count(), 4)
    assert.equal(await rows.filter({ has: page.locator(".eld-reading") }).count(), 2)
    const verb = rows.filter({ has: page.getByRole("button", { name: /动词 英音 rɪˈkɔːd$/ }) })
    assert.match(await verb.locator("h3 .eld-pos").innerText(), /^v[ti]?\./)
    await byTab(record.forms.length ? "词形与短语" : "常用短语").click()
    await shot("record-forms")
    await byTab("释义与发音").click()
    assert.equal(await rows.count(), illustrated(record).length)
    await page.setViewportSize(wide)
    await checkVoice(byButton("英音 ˈrekɔːd; rɪˈkɔːd"), { audio: "record", type: "1" })
    await checkVoice(byButton("美音 ˈrekərd; rɪˈkɔːrd"), { audio: "record", type: "2" })
    await checkVoice(app.getByRole("button", { name: /名词.*英音 ˈrekɔːd$/ }), {
      audio: "record",
      type: "1",
      phonetic: "ˈrekɔːd",
    })
    await checkVoice(app.getByRole("button", { name: /动词 英音 rɪˈkɔːd$/ }), {
      audio: "record",
      type: "1",
      phonetic: "rɪˈkɔːd",
    })
    await checkVoice(app.getByRole("button", { name: /名词.*美音 ˈrekərd$/ }), {
      audio: "record",
      type: "2",
      phonetic: "ˈrekərd",
    })
    await checkVoice(app.getByRole("button", { name: /动词 美音 rɪˈkɔːrd$/ }), {
      audio: "record",
      type: "2",
      phonetic: "rɪˈkɔːrd",
    })
    await rail("wind").click()
    await byButton("英音 wɪnd; waɪnd").waitFor()
    await fits()
    assert.equal(await app.locator(".eld-phone").count(), 2)
    await shot("wind")
    await rail("orange").click()
    const orangeUK = byButton("英音 ˈɒrɪndʒ; ˈɒrəndʒ")
    const orangeUS = byButton("美音 ˈɔːrɪndʒ")
    await orangeUK.waitFor()
    await fits()
    assert.equal(await app.locator(".eld-phone").count(), 2)
    assert.equal(await meanings.count(), 0)
    assert.deepEqual(await summary.locator(".eld-pos").allTextContents(), ["n.", "adj."])
    if (!config.live) {
      assert.deepEqual(await summary.locator("p").allTextContents(), [
        "橙，柑，橘；橙汁，橘汁",
        "橙色的",
      ])
      assert.deepEqual(await remaining.locator("p").allTextContents(), ["橙子", "橙色"])
      assert.ok(await byTab("双语例句").isVisible())
    }
    await shot("orange")
    await checkVoice(orangeUK, { audio: "orange", type: "1" })
    await checkVoice(orangeUS, { audio: "orange", type: "2" })
    await rail("classroom").click()
    const classroomUK = byButton("英音 ˈklɑːsruːm; ˈklɑːsrʊm")
    const classroomUS = byButton("美音 ˈklæsruːm; ˈklæsrʊm")
    await classroomUK.waitFor()
    assert.equal(await meanings.count(), 0)
    assert.match(await summary.innerText(), /教室/)
    assert.equal(await app.locator(".eld-phone").count(), 2)
    assert.deepEqual(await app.locator(".eld-heading .eld-phone b").allTextContents(), [
      "/ˈklɑːsruːm; ˈklɑːsrʊm/",
      "/ˈklæsruːm; ˈklæsrʊm/",
    ])
    await fits()
    await shot("classroom")
    for (const width of [834, 390, 320]) {
      await page.setViewportSize({ width, height: width === 834 ? 1112 : 844 })
      await fits()
      await shot("classroom-" + width)
    }
    await checkVoice(classroomUK, { audio: "classroom", type: "1" })
    await checkVoice(classroomUS, { audio: "classroom", type: "2" })
    await page.setViewportSize(wide)
    await rail("look up").click()
    await byButton("英音").waitFor()
    if (!config.live) {
      assert.deepEqual(await summary.locator("p").allTextContents(), ["查阅"])
      assert.equal(await remaining.count(), 0)
    }
    await shot("phrase")
    failAudio = true
    await byButton("美音").click()
    await app.getByText(/发音播放失败/).waitFor()
    assert.ok(await app.locator(".eld-summary, .eld-senses").first().isVisible())
    failAudio = false
    await rail("appple").click()
    await byButton("修改拼写").click()
    const edit = page.getByRole("dialog", { name: "修改单词" })
    assert.equal(await edit.getByRole("textbox").inputValue(), "appple")
    await edit.getByRole("button", { name: "取消" }).click()
    await edit.waitFor({ state: "hidden" })
    await shot("suggestions")
    await app.getByRole("searchbox", { name: "搜索单词" }).fill("scho")
    assert.equal(await app.locator(".eld-page nav button").count(), 1)
    await rail("school").click()
    await schoolSummary.waitFor()
    await byButton("返回单词书").click()
    await selected.waitFor()
    assert.ok(await selected.isChecked())
    assert.equal(await byButton("school").evaluate((el) => document.activeElement === el), true)
    const search = app.getByRole("searchbox", { name: "搜索单词" })
    await search.fill("oo")
    await byButton("school").click()
    await schoolSummary.waitFor()
    assert.equal(await app.locator(".eld-page nav button").count(), 3)
    await rail("classroom").click()
    await classroomUS.waitFor()
    assert.equal(await app.locator(".eld-phone").count(), 2)
    await page.keyboard.press("Escape")
    assert.equal(await search.inputValue(), "oo")
    await search.fill("")
    // Delay a genuine response until a different word has rendered.
    let release, started
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const waiting = new Promise((resolve) => {
      started = resolve
    })
    await page.route(
      detailRoute,
      async (route) => {
        const response = await route.fetch()
        started()
        await gate
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    await byButton("school").click()
    await waiting
    await rail("bass").click()
    await byButton("鲈鱼 美音 bæs").waitFor()
    const late = page.waitForResponse((res) => res.url().endsWith("/runtime/wordbook-detail"))
    release()
    await late
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
    assert.equal(await app.locator(".eld-heading h1").textContent(), "bass")
    assert.equal(await schoolSummary.count(), 0)
    await page.route(detailRoute, (route) => route.abort(), { times: 1 })
    await rail("school").click()
    await byButton("重新查询").click()
    await schoolSummary.waitFor()
    await page.route(detailRoute, (route) => route.abort(), { times: 1 })
    await byTab("更多用法").click()
    await byButton("重新查询").waitFor()
    await byTab("释义与发音").click()
    await schoolSummary.waitFor()
    await byButton("返回单词书").click()
    await page.setViewportSize({ width: 390, height: 620 })
    const list = app.locator(".elw-word-scroll")
    // Measure after centring the target, before Playwright would otherwise scroll it into view.
    await byButton("appple").evaluate((el) => el.scrollIntoView({ block: "center" }))
    const scroll = await list.evaluate((el) => el.scrollTop)
    assert.ok(scroll > 0)
    await byButton("appple").click()
    await byButton("修改拼写").waitFor()
    await byButton("返回单词书").click()
    assert.equal(await list.evaluate((el) => el.scrollTop), scroll)
    await byButton("appple").click()
    await byButton("修改拼写").click()
    await edit.getByRole("textbox").fill("school")
    await edit.getByRole("button", { name: "保存单词" }).click()
    await edit.getByRole("alert").waitFor()
    await edit.getByRole("textbox").fill("apple")
    await edit.getByRole("button", { name: "保存单词" }).click()
    await edit.waitFor({ state: "hidden" })
    await app.getByRole("heading", { name: "apple", exact: true }).waitFor()
    await byTab("释义与发音").waitFor()
    assert.equal(reads.at(-1).version, 2)
    await byButton("返回单词书").click()
    assert.equal(await byButton("appple").count(), 0)
    assert.deepEqual(errors, [])
    console.log(
      "Dictionary acceptance passed",
      touch ? "WebKit" : "Chromium",
      config.live ? "live" : "offline",
    )
  } catch (error) {
    await shot("failed")
    console.error(
      "Dictionary diagnostics",
      errors,
      await app.innerText().then((t) => t.slice(0, 240)),
    )
    throw error
  } finally {
    await browser.close()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
