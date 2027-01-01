/* Use Playwright for the installed plugin and its PC/iPad acceptance matrix. */
const assert = require("node:assert/strict")
const crypto = require("node:crypto")
const fs = require("node:fs")
const net = require("node:net")
const os = require("node:os")
const path = require("node:path")
const { execFileSync, spawn } = require("node:child_process")
const { chromium, webkit } = require("playwright")

const root = path.resolve(__dirname, "../..")
const python = process.env.LELE_TEST_PYTHON || path.join(root, ".venv/bin/python")
const packageFile = process.argv[2]
if (!packageFile || !process.env.LELE_TEST_CONFIG) {
  throw Error(
    "Pass the zhishudali package path and set LELE_TEST_CONFIG to the local test cluster.",
  )
}
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "zhishudali-qa-"))
const reportDir = process.env.LELE_ZHISHUDALI_REPORT_DIR || path.join(root, "output/zhishudali-qa")
fs.mkdirSync(reportDir, { recursive: true })
const password = "QA7-" + crypto.randomBytes(14).toString("hex")
const children = []
const browsers = []
const checks = []
const failures = []
const image =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAE0lEQVR4nGM8cfsUAwwwwVl4OQB6TAJ1n4pjKgAAAABJRU5ErkJggg=="

const PUB = "FS001FG001"
const SMART = "FS001FG053"
const libraries = [
  { code: PUB, name: "预借书库", available: true },
  { code: SMART, name: "智能立库", available: true },
]
const address = {
  id: "11",
  name: "样例收件人",
  phone: "13900000123",
  province: "广东省",
  city: "佛山市",
  area: "禅城区",
  town: "",
  detail: "隔离样例地址",
  isDefault: true,
}
const coupon = {
  id: "31",
  title: "预借书库免邮券",
  libraryCode: PUB,
  libraryName: "预借书库",
  beginDate: "2020-01-01",
  endDate: "2099-12-31",
  claimed: 1,
  remaining: 1,
  status: "usable",
}
const book = {
  recordId: "101",
  id: "101-fslib",
  title: "南风古灶的故事",
  author: "验收作者",
  publisher: "验收出版社",
  year: "2025",
  isbn: "9787111128069",
  place: "预借书库",
  libCode: PUB,
  canLoanCount: 3,
  cover: "https://img1.doubanio.com/mpic/s123.jpg",
  catalogRef: "fixture-book-ref",
}
const records = [
  book,
  ...Array.from({ length: 11 }, (_, index) => ({
    ...book,
    recordId: String(150 + index),
    id: `b-${index}`,
    title: [
      "岭南民居",
      "佛山陶艺",
      "河流笔记",
      "森林观测",
      "少年天文学",
      "读顺德",
      "园林里的四季",
      "我们的博物馆",
      "南方鸟类",
      "水乡记忆",
      "小小地理学家",
    ][index],
  })),
]
const findRecords = [
  { ...book, place: "佛山市图书馆主馆网络借阅书库·超长名称验收样例".repeat(2) },
  { ...records[1], cover: "", author: "", canLoanCount: 0 },
  { ...records[2], title: "佛山陶艺：从石湾窑到岭南生活的工艺、材料与百年传承", canLoanCount: null },
  ...records.slice(3),
  ...Array.from({ length: 18 }, (_, index) => ({
    ...book,
    recordId: String(200 + index),
    id: `page-book-${index}`,
    title: `分页图书 ${index + 1}`,
  })),
]
const searchRecords = [
  book,
  { ...book, libCode: SMART, id: "101-smart", place: "智能立库" },
  { ...records[1], cover: "" },
  ...records.slice(2, 5),
]
const favoriteRecords = [
  records[1],
  { ...records[2], cover: "", canLoanCount: 0 },
  ...records.slice(3, 5),
]
const selectBook = { recordId: book.recordId, libraryCode: PUB, volume: "1:1" }
const cartEntry = { book, volume: "1:1", volumeLabel: "全册", rowRef: crypto.randomBytes(32).toString("base64url") }
const orderRecords = [
  {
    id: "51",
    number: "QILE-TEST-51",
    type: "1",
    status: "9",
    libraryCode: PUB,
    libraryName: "预借书库",
    createdAt: "2026-01-02 12:00:00",
    amount: 0,
    waybill: "JD001234",
    logisticsReference: "test-order-ref",
    books: records.slice(0, 5).map((record) => ({ ...record, volume: "1:1" })),
  },
  {
    id: "52",
    number: "QILE-TEST-52",
    type: "1",
    status: "10",
    libraryCode: SMART,
    libraryName: "佛山市图书馆智能立库",
    createdAt: "2026-01-01 12:00:00",
    amount: null,
    waybill: "JD-TEST-52",
    books: [{ ...records[5], cover: "", volume: "2:2" }],
  },
  {
    id: "53",
    number: "QILE-TEST-53",
    type: "2",
    status: "10",
    libraryCode: PUB,
    libraryName: "预借书库",
    createdAt: "2026-01-03 12:00:00",
    amount: null,
    waybill: "",
    books: [{ ...book, volume: "1:1" }],
  },
  {
    id: "54",
    number: "QILE-TEST-54",
    type: "2",
    status: "8",
    libraryCode: PUB,
    libraryName: "预借书库",
    createdAt: "2026-01-04 12:00:00",
    amount: 0,
    waybill: "",
    books: [{ ...book, volume: "1:1" }],
  },
]
const quoteId = "81fd51ea-6481-48af-9d94-63e1bf8cb945"
const ok = (data) => ({ ok: true, data })
const pagination = (page, total, pageSize = 12) => ({
  page,
  pageSize,
  total,
  pages: Math.ceil(total / pageSize),
  hasNextPage: page * pageSize < total,
})

function mockLibrary(initial = true, {
  configured = true, failFirstNextPage = false, holdFirstFavoriteAdd = false,
  cartInitially = false, favoritesInitially = [], initialRevision,
} = {}) {
  let connected = initial,
    cart = cartInitially,
    receipt = null
  const favorites = new Map(favoritesInitially.map((record) => [record.recordId, record]))
  let submits = 0
  let removals = 0
  let removalError
  let loseRemovalResponse = false
  let loseSubmitResponse = false
  let failFirstReceiptLookup = false
  const operationResults = new Map()
  let revision = initialRevision ?? (initial ? 2 : 1)
  let captchaCount = 0
  let rememberedUsername
  let rememberedPassword
  let expired = false
  const seen = []
  const findRequests = []
  let releaseFavoriteAdd = () => {}
  const favoriteAddGate = new Promise((resolve) => {
    releaseFavoriteAdd = resolve
  })
  let holdFavoriteAdd = holdFirstFavoriteAdd
  const session = () => ({
    status: connected ? "connected" : expired ? "reconnect_required" : "unbound",
    configured,
    canManageConnection: true,
    bindingRevision: revision,
    maskedAccount: connected ? "****1234" : null,
  })
  const member = () => ({
    favorites: [...favorites.keys()],
    cart: cart ? [selectBook] : [],
  })
  async function respond(route) {
    const request = route.request()
    const runtimePath = new URL(request.url()).pathname.split("/runtime/")[1]
    if (runtimePath.startsWith("reading/")) {
      if (runtimePath === "reading/lookup") return route.fulfill({ json: ok({items:[]}) })
      return route.continue()
    }
    const scoped = /^binding\/([0-9]+)\/(.+)$/.exec(runtimePath)
    if (!runtimePath.startsWith("auth/")) {
      assert.equal(Number(scoped?.[1]), session().bindingRevision)
    }
    const endpoint = scoped?.[2] || runtimePath
    const input = request.postDataJSON() ?? {}
    seen.push(endpoint)
    let result
    switch (endpoint) {
      case "auth/status":
        result = session()
        break
      case "auth/captcha":
        assert.equal(input.bindingRevision, revision)
        result = { challengeId: "mock-challenge-" + ++captchaCount, image, rememberedUsername }
        break
      case "auth/login":
        assert.equal(input.bindingRevision, revision)
        assert.equal(input.challengeId, "mock-challenge-" + captchaCount)
        assert.equal(input.username, "QA1234")
        if (input.useSavedPassword) {
          assert.equal(input.username, rememberedUsername)
          assert.equal(input.rememberLogin, true)
          assert.ok(!Object.hasOwn(input, "password"))
        } else {
          assert.equal(input.password, "fixture-library-password")
        }
        assert.equal(input.code, "AB123")
        if (!input.rememberLogin) rememberedPassword = undefined
        else if (!input.useSavedPassword) rememberedPassword = input.password
        rememberedUsername = input.rememberLogin ? input.username : undefined
        assert.deepEqual(Object.keys(input).sort(), [
          "bindingRevision", "challengeId", "code", ...(input.useSavedPassword ? [] : ["password"]),
          "rememberLogin", "useSavedPassword", "username",
        ])
        connected = true
        expired = false
        configured = true
        revision++
        result = session()
        break
      case "auth/disconnect":
        assert.equal(input.bindingRevision, revision)
        connected = false
        expired = false
        revision++
        result = session()
        break
      case "auth/forget-login":
        assert.deepEqual(input, { bindingRevision: revision })
        rememberedUsername = undefined
        rememberedPassword = undefined
        result = {}
        break
      case "auth/reveal-password":
        assert.equal(request.method(), "POST")
        assert.deepEqual(input, { bindingRevision: revision, username: rememberedUsername })
        assert.ok(rememberedPassword)
        result = { password: rememberedPassword }
        break
      case "catalog/categories":
        result = {
          items: [
            {
              id: "a",
              code: "A",
              name: "文学",
              children: [{ id: "a1", code: "A1", name: "儿童文学", children: [] }],
            },
            { id: "b", code: "B", name: "历史地理", children: [] },
            { id: "c", code: "C", name: "自然科学", children: [] },
          ],
        }
        break
      case "catalog/libraries":
        result = { items: libraries }
        break
      case "catalog/find": {
        const { classno, keyword, page, pageSize } = input
        assert.ok(classno)
        assert.equal(pageSize, 20)
        findRequests.push(input)
        if (failFirstNextPage && classno === "A" && page === 2) {
          failFirstNextPage = false
          return route.fulfill({
            json: {
              ok: false,
              error: { code: "UPSTREAM_TIMEOUT", message: "分页查询超时，请重试。" },
            },
          })
        }
        const matches = classno === "A" && !keyword ? findRecords : records
        const start = (page - 1) * pageSize
        result = {
          items: matches.slice(start, start + pageSize),
          pagination: pagination(page, matches.length, pageSize),
        }
        break
      }
      case "catalog/search":
        result = {
          items: searchRecords,
          pagination: pagination(1, searchRecords.length),
        }
        break
      case "catalog/detail":
        result = {
          book,
          description: "走进一座仍在使用的岭南古窑。",
          warnings: [],
          holdings: [
            {
              libraryCode: PUB,
              name: "预借书库",
              available: 3,
              volumes: [{ value: "1:1", label: "全册" }],
            },
          ],
        }
        break
      case "member/state":
        result = member()
        break
      case "member/favorites":
        result = { items: [...favorites.values()] }
        break
      case "member/favorites/add": {
        if (holdFavoriteAdd) {
          holdFavoriteAdd = false
          await favoriteAddGate
        }
        const added = records.find((record) => record.recordId === input.recordId)
        assert.ok(added && input.operationId)
        favorites.set(added.recordId, added)
        result = { ok: true, state: member() }
        break
      }
      case "member/favorites/remove":
        assert.ok(input.operationId)
        favorites.delete(input.recordId)
        result = { ok: true, state: member() }
        break
      case "member/cart":
        result = { items: cart ? [cartEntry] : [] }
        break
      case "member/cart/add":
        assert.ok(input.operationId && input.items[0].volume === "1:1")
        cart = true
        result = { state: member(), added: [selectBook], alreadyPresent: [] }
        break
      case "member/cart/remove":
        assert.ok(input.operationId)
        assert.equal(input.rowRef, cartEntry.rowRef)
        if (removalError) return route.fulfill(removalError)
        removals++
        cart = false
        operationResults.set(input.operationId, { state: "succeeded" })
        if (loseRemovalResponse) {
          return route.fulfill({
            status: 503,
            json: { kind: "plugin_updating", error: "应用服务暂不可用，请稍后重试。" },
          })
        }
        result = { state: member() }
        break
      case "member/operations/close-if-unstarted":
        assert.equal(input.path, "member/cart/remove")
        result = operationResults.get(input.operationId) || { state: "cancelled" }
        operationResults.set(input.operationId, result)
        break
      case "member/addresses":
        result = { items: [address] }
        break
      case "member/coupons":
        result = {
          available: [],
          mine: [coupon],
          counts: { available: 0, mine: 1 },
          claimEnabled: false,
        }
        break
      case "checkout/context":
        result = { cart: [cartEntry], addresses: [address], coupons: [coupon] }
        break
      case "checkout/prepare":
        assert.deepEqual(input, {
          items: [selectBook],
          addressId: address.id,
          coupons: [{ libraryCode: PUB, couponId: coupon.id }],
        })
        result = {
          quote: {
            id: quoteId,
            expiresAt: new Date(Date.now() + 180000).toISOString(),
            address,
            count: 1,
            amount: 0,
            groups: [
              { libraryCode: PUB, libraryName: "预借书库", items: [cartEntry], amount: 0, coupon },
            ],
          },
        }
        break
      case "checkout/submit":
        assert.equal(input.id, quoteId)
        submits++
        receipt = {
          id: quoteId,
          status: "submitted",
          cleanup: "pending",
          amount: 0,
          count: 1,
          message: "借阅订单已提交，借书车还有待清理的图书。",
        }
        result = receipt
        if (loseSubmitResponse) {
          failFirstReceiptLookup = true
          return route.fulfill({ json: {} })
        }
        break
      case "checkout/cleanup":
        assert.equal(input.id, quoteId)
        receipt = { ...receipt, cleanup: "done", message: "本次选中的图书已移出借书车。" }
        result = receipt
        cart = false
        break
      case "checkout/receipts":
        result = { items: receipt?.cleanup === "pending" ? [receipt] : [] }
        break
      case `checkout/status/${quoteId}`:
        if (failFirstReceiptLookup) {
          failFirstReceiptLookup = false
          return route.fulfill({ json: {
            ok: false, error: { code: "ACTION_UNAVAILABLE", message: "借阅回执接口暂不可用。" },
          } })
        }
        result = receipt
        break
      case "orders/history": {
        const matches = orderRecords.filter((order) =>
          order.type === input.type && (input.status === "all" || order.status === input.status),
        )
        const start = (input.page - 1) * input.pageSize
        result = {
          items: matches.slice(start, start + input.pageSize),
          pagination: pagination(input.page, matches.length, input.pageSize),
        }
        break
      }
      case "orders/logistics":
        assert.equal(input.reference, "test-order-ref")
        result = {
          waybill: "JD001234",
          carrier: "京东物流",
          events: [
            {
              time: "2026-01-02 10:30:00",
              title: "已到佛山转运中心",
              description: "隔离模拟轨迹",
              status: "运输中",
            },
          ],
        }
        break
      default:
        if (endpoint.startsWith("member/operations/")) {
          result = operationResults.get(endpoint.split("/").at(-1))
          if (!result) {
            return route.fulfill({ json: { ok: false, error: {
              code: "OPERATION_NOT_FOUND", message: "找不到本次操作回执。",
            } } })
          }
          break
        }
        throw Error(`Unexpected library operation ${endpoint}`)
    }
    await route.fulfill({ json: ok(result) })
  }
  return {
    respond, seen, findRequests, releaseFavoriteAdd,
    expireSession: () => { connected = false; expired = true },
    rememberedPassword: () => rememberedPassword,
    submits: () => submits,
    removals: () => removals,
    setRemovalError: (response) => { removalError = response },
    dropRemovalResponse: () => { loseRemovalResponse = true },
    dropSubmitResponse: () => { loseSubmitResponse = true },
    restoreCart: () => { cart = true },
  }
}

async function port() {
  const server = net.createServer()
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject),
  )
  const value = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return value
}

function start(args, env, name) {
  const log = fs.openSync(path.join(scratch, `${name}.log`), "w")
  children.push(spawn(python, args, { cwd: root, env, stdio: ["ignore", log, log] }))
  fs.closeSync(log)
}

async function ready(origin) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(`${origin}/api/health`)).ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  throw Error(`Host failed to start; see ${scratch}`)
}

async function signIn(page, origin, childId) {
  await page.route("**/api/child-avatars", (route) =>
    route.fulfill({ json: { avatars: [], expiresIn: 3600 } }),
  )
  await page.goto(`${origin}/children/${childId}`)
  await page.locator("#loginName").fill("zhifamily")
  await page.locator("#loginPassword").fill(password)
  await page.locator('#loginForm button[type="submit"]').click()
  await page.locator('[data-view="plugin:zhishudali"]').waitFor()
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(reportDir, `${name}.png`), animations: "disabled" })
}

async function noOverflow(page) {
  const geometry = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }))
  assert.ok(geometry.content <= geometry.width + 1, JSON.stringify(geometry))
}

async function mockCoverCdn(page) {
  await page.route(book.cover, (route) => {
    assert.equal(route.request().resourceType(), "image")
    assert.equal(route.request().headers().referer, undefined)
    return route.fulfill({
      contentType: "image/png",
      body: Buffer.from(image.split(",")[1], "base64"),
    })
  })
}

async function verifyDirectCover(page, mock) {
  const selector = ".zsd-find .zsd-cover img"
  await page.waitForFunction(
    ({ selector, url }) => {
      const image = document.querySelector(selector)
      return image?.src === url && image.naturalWidth > 0
    },
    { selector, url: book.cover },
  )
  assert.ok(!mock.seen.includes("catalog/cover"))
  const imageBackground = await page
    .locator(selector)
    .first()
    .evaluate((img) => getComputedStyle(img.parentElement).backgroundColor)
  const noCover = page
    .locator(".zsd-find")
    .getByRole("button", { name: "查看《岭南民居》馆藏", exact: true })
    .locator(".zsd-cover")
  await noCover.locator("svg").waitFor()
  const placeholderBackground = await noCover.evaluate(
    (frame) => getComputedStyle(frame).backgroundColor,
  )
  assert.equal(imageBackground, "rgba(0, 0, 0, 0)")
  assert.notEqual(placeholderBackground, imageBackground)
}

async function verifyFindLayout(page) {
  const layout = await page.locator(".zsd-find").evaluate((pane) => {
    const box = (selector) => pane.querySelector(selector).getBoundingClientRect()
    const panel = pane.closest(".zsd-app")
    const panelStyle = getComputedStyle(panel)
    const cover = pane.querySelector(".zsd-book-card .zsd-cover")
    const coverStyle = getComputedStyle(cover)
    const scrollport = pane.querySelector(".zsd-find-results")
    const scrollStyle = getComputedStyle(scrollport)
    const center = ({ top, height }) => top + height / 2
    const input = box('input[type="search"]')
    const search = box('button[type="submit"]')
    const sort = box('[aria-label="排序方式"]')
    const selectedSortStyle = getComputedStyle(
      pane.querySelector('[role="radio"][aria-checked="true"]'),
    )
    const inactiveSortStyle = getComputedStyle(
      pane.querySelector('[role="radio"][aria-checked="false"]'),
    )
    const searchStyle = getComputedStyle(pane.querySelector('button[type="submit"]'))
    const grid = pane.querySelector(".zsd-book-grid")
    const cards = [...grid.querySelectorAll(".zsd-book-card")].slice(0, 4)
    const cardAlignment = cards.map((card) => {
      const rect = card.getBoundingClientRect()
      const title = card.querySelector(".zsd-book-title").getBoundingClientRect()
      const stock = card.querySelector(".zsd-book-stock").getBoundingClientRect()
      return { titleInset: title.top - rect.top, stockInset: rect.bottom - stock.bottom }
    })
    return {
      headerBadges: panel.querySelectorAll('.zsd-nav [data-slot="badge"]').length,
      categoryLabels: pane.querySelectorAll(".zsd-category-name").length,
      cornerRadii: ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((corner) =>
        parseFloat(panelStyle[`border${corner}Radius`]),
      ),
      inputCenter: center(input),
      searchCenter: center(search),
      sortCenter: center(sort),
      selectedSortColor: selectedSortStyle.backgroundColor,
      inactiveSortColor: inactiveSortStyle.backgroundColor,
      primaryColor: searchStyle.backgroundColor,
      controlsInOrder: input.right <= search.left && search.right <= sort.left,
      stock: cards[0].querySelector(".zsd-book-stock").textContent.trim(),
      cardAlignment,
      cardRowGap: getComputedStyle(grid).rowGap,
      coverWidth: cover.getBoundingClientRect().width,
      coverHeight: cover.getBoundingClientRect().height,
      coverBorders: ["Top", "Right", "Bottom", "Left"].map((side) =>
        parseFloat(coverStyle[`border${side}Width`]),
      ),
      overflowX: scrollStyle.overflowX,
      overflowY: scrollStyle.overflowY,
      overscrollX: scrollStyle.overscrollBehaviorX,
      touchAction: scrollStyle.touchAction,
      clientWidth: scrollport.clientWidth,
      scrollWidth: scrollport.scrollWidth,
    }
  })
  assert.equal(layout.headerBadges, 0)
  assert.equal(layout.categoryLabels, 0)
  assert.ok(layout.cornerRadii.every((radius) => radius > 0 && radius === layout.cornerRadii[0]))
  assert.ok(layout.controlsInOrder, JSON.stringify(layout))
  assert.ok(Math.abs(layout.inputCenter - layout.searchCenter) <= 1, JSON.stringify(layout))
  assert.ok(Math.abs(layout.inputCenter - layout.sortCenter) <= 1, JSON.stringify(layout))
  assert.equal(layout.selectedSortColor, layout.primaryColor)
  assert.notEqual(layout.selectedSortColor, layout.inactiveSortColor)
  assert.equal(layout.stock, "可借 3 册")
  assert.equal(layout.cardRowGap, "12px")
  const [firstCard] = layout.cardAlignment
  assert.ok(
    layout.cardAlignment.every(({ titleInset, stockInset }) =>
      Math.abs(titleInset - firstCard.titleInset) <= 1 &&
      Math.abs(stockInset - firstCard.stockInset) <= 1 &&
      Math.abs(titleInset - stockInset) <= 1,
    ),
    JSON.stringify(layout.cardAlignment),
  )
  assert.ok(Math.abs(layout.coverWidth - 84) < 0.001 && Math.abs(layout.coverHeight - 126) < 0.001,
    `Unexpected cover size ${layout.coverWidth} × ${layout.coverHeight}`)
  assert.deepEqual(layout.coverBorders, [0, 0, 0, 0])
  assert.equal(layout.overflowX, "hidden")
  assert.equal(layout.overflowY, "auto")
  assert.equal(layout.overscrollX, "none")
  assert.match(layout.touchAction, /\bpan-y\b/)
  assert.doesNotMatch(layout.touchAction, /\bpan-x\b/)
  assert.ok(layout.scrollWidth <= layout.clientWidth + 1, JSON.stringify(layout))
}

async function verifyFindTouchGestures(page) {
  const results = page.locator(".zsd-find-results")
  await results.evaluate((element) => element.scrollTo(0, 0))
  const box = await results.boundingBox()
  const x = Math.round(box.x + 200)
  const y = Math.round(box.y + 180)
  const position = () =>
    results.evaluate((element) => [element.scrollLeft, element.scrollTop, scrollX])
  const before = await position()
  const cdp = await page.context().newCDPSession(page)
  async function gesture(dx, dy) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
    for (let i = 1; i <= 10; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x - (dx * i) / 10, y: y - (dy * i) / 10 }],
      })
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)))
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  }
  try {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true })
    await gesture(140, 0)
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    )
    assert.deepEqual(await position(), before)
    await gesture(0, 140)
    await page.waitForFunction(() => document.querySelector(".zsd-find-results").scrollTop > 35)
    const [left, , viewportLeft] = await position()
    assert.deepEqual([left, viewportLeft], [0, before[2]])
  } finally {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false })
    await cdp.detach()
    await results.evaluate((element) => element.scrollTo(0, 0))
  }
}

async function verifyFindPagination(page, mock, { retry = false } = {}) {
  const results = page.locator(".zsd-find .zsd-results")
  const cards = results.locator(".zsd-book-card")
  const firstQuery = { classno: "A", keyword: "", sort: "new", page: 1, pageSize: 20 }
  const secondQuery = { ...firstQuery, page: 2 }
  assert.deepEqual(mock.findRequests[0], firstQuery)
  assert.equal(await page.getByRole("button", { name: "全部分类", exact: true }).count(), 0)
  await cards.nth(19).waitFor()
  const started = Date.now()
  let place
  while (!mock.findRequests.some((query) => query.page === 2)) {
    place = await results.evaluate((scrollport) => {
      const footer = scrollport.querySelector(".zsd-pagination")
      const gap = footer
        ? footer.getBoundingClientRect().top - scrollport.getBoundingClientRect().bottom
        : null
      const prefetch = Math.max(720, scrollport.clientHeight)
      if (footer && gap > prefetch) scrollport.scrollTop += gap - (prefetch - 32)
      return {
        scrollTop: scrollport.scrollTop,
        remaining: scrollport.scrollHeight - scrollport.clientHeight - scrollport.scrollTop,
      }
    })
    if (Date.now() - started > 4000) {
      throw new Error(`Next page stayed beyond the prefetch window: ${JSON.stringify(place)}`)
    }
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)))
  }
  place ??= await results.evaluate((scrollport) => ({
    scrollTop: scrollport.scrollTop,
    remaining: scrollport.scrollHeight - scrollport.clientHeight - scrollport.scrollTop,
  }))
  assert.ok(
    place.scrollTop === 0 || place.remaining > 120,
    `Next page started at the list end: ${JSON.stringify(place)}`,
  )
  if (retry) {
    await results.getByText("分页查询超时，请重试。", { exact: true }).waitFor()
    assert.deepEqual(mock.findRequests, [firstQuery, secondQuery])
    assert.equal(await cards.count(), 20)
    await results.getByRole("button", { name: "重试", exact: true }).click()
  }
  await results.getByRole("button", { name: "查看《分页图书 18》馆藏", exact: true }).waitFor()
  assert.equal(await cards.count(), findRecords.length)
  assert.equal(await results.getByRole("button", { name: "加载更多", exact: true }).count(), 0)
  await results.evaluate((scrollport) => {
    scrollport.scrollTop = scrollport.scrollHeight
  })
  assert.deepEqual(
    mock.findRequests,
    retry ? [firstQuery, secondQuery, secondQuery] : [firstQuery, secondQuery],
  )
}

async function openLoginTab(page) {
  await page.getByRole("tab", { name: "登录图书馆", exact: true }).click()
  return loginPage(page)
}

async function loginPage(page) {
  await page.getByRole("heading", { name: "登录「知书达里」", exact: true }).waitFor()
  const form = page.getByRole("form", { name: "登录「知书达里」", exact: true })
  assert.deepEqual(await form.locator("label").allTextContents(), [
    "读者证号", "密码", "图片验证码", "记住账号和密码",
  ])
  await form.getByRole("img", { name: "图书馆图片验证码" }).waitFor()
  const captcha = await form.locator(".zsd-captcha").evaluate((row) => {
    const [input, image, refresh] = row.children
    const borders = getComputedStyle(image)
    return {
      inputHeight: input.getBoundingClientRect().height,
      imageHeight: image.getBoundingClientRect().height,
      hasBorder: [
        "borderTopWidth",
        "borderRightWidth",
        "borderBottomWidth",
        "borderLeftWidth",
      ].some((side) => parseFloat(borders[side]) > 0),
      refreshWidth: refresh.getBoundingClientRect().width,
      refreshText: refresh.textContent.trim(),
    }
  })
  assert.equal(captcha.imageHeight, captcha.inputHeight)
  assert.equal(captcha.hasBorder, false)
  assert.ok(captcha.refreshWidth >= 44)
  assert.equal(captcha.refreshText, "")
  assert.equal(await page.getByText("再由管理员登记").count(), 0)
  assert.ok(await form.getByLabel("读者证号").isEditable())
  assert.ok(await form.getByLabel("密码", { exact: true }).isEditable())
  assert.equal(await form.getByText(/OpenID/i).count(), 0)
  assert.equal(await page.getByRole("tab", { name: "找书", exact: true }).count(), 0)
  assert.equal(await page.getByRole("tab", { name: "全库搜索", exact: true }).count(), 0)
  assert.equal(await page.getByRole("tab", { name: "我的", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: /^图书馆账号/ }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "登录", exact: true }).isEnabled(), false)
  return form
}

async function verifyLiveCaptcha(browser, origin, childId) {
  const page = await browser.newPage()
  watch(page)
  await signIn(page, origin, childId)
  const image = page.getByRole("img", { name: "图书馆图片验证码" })
  const load = async (trigger) => {
    const [response] = await Promise.all([
      page.waitForResponse("**/plugins/zhishudali/runtime/auth/captcha"),
      trigger.click(),
    ])
    const { ok, data, error } = await response.json()
    assert.ok(ok && data?.challengeId, error?.code || "Missing CAPTCHA challenge")
    assert.ok(!Object.hasOwn(data, "openid"))
    await image.waitFor()
    const decoded = await image.evaluate(async (img, expected) => {
      await img.decode()
      return img.src === expected && img.naturalWidth > 0 && img.naturalHeight > 0
    }, data.image)
    assert.ok(decoded)
    return data.challengeId
  }
  await page.locator('[data-view="plugin:zhishudali"]').click()
  const first = await load(page.getByRole("tab", { name: "登录图书馆", exact: true }))
  // The host permits one challenge every two seconds.
  await new Promise((resolve) => setTimeout(resolve, 2100))
  const next = await load(page.getByRole("button", { name: "刷新验证码" }))
  assert.ok(first !== next, "Refresh must issue a new challenge")
  await screenshot(page, "pc-login-captcha")
  await page.close()
  checks.push("Installed worker loads and refreshes a real library CAPTCHA without submitting a login")
}

async function connectLibrary(page, form, { touch = false } = {}) {
  await form.getByLabel("读者证号").fill("QA1234")
  await form.getByLabel("密码", { exact: true }).fill("fixture-library-password")
  const password = form.getByLabel("密码", { exact: true })
  const enteredPassword = await password.inputValue()
  assert.equal(await password.getAttribute("type"), "password")
  for (const [label, type] of [["显示密码", "text"], ["隐藏密码", "password"]]) {
    const eye = form.getByRole("button", { name: label, exact: true })
    if (touch) await eye.tap()
    else await eye.click()
    assert.equal(await password.getAttribute("type"), type)
    assert.equal(await password.inputValue(), enteredPassword)
  }
  await form.getByLabel("图片验证码", { exact: true }).fill("AB123")
  const login = page.getByRole("button", { name: "登录", exact: true })
  assert.ok(await login.isEnabled())
  if (touch) await login.tap()
  else await login.click()
  await page.getByRole("button", { name: /南风古灶的故事/ }).waitFor()
  assert.equal(await form.count(), 0)
  assert.equal(
    await page.getByRole("tab", { name: "找书", exact: true }).getAttribute("aria-selected"),
    "true",
  )
}

function watch(page) {
  page.on("pageerror", (error) => failures.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error" && !message.location().url.endsWith("/api/auth/me")) {
      failures.push(`${message.location().url}: ${message.text()}`)
    }
  })
}

async function run() {
  const parentPort = await port()
  const adminPort = await port()
  const origin = `http://127.0.0.1:${parentPort}`
  const fixture = JSON.parse(
    execFileSync(
      python,
      [
        "tests/fixtures/plugins/zhishudali_browser.py",
        scratch,
        path.resolve(packageFile),
        String(parentPort),
        String(adminPort),
      ],
      {
        cwd: root,
        input: JSON.stringify({ password }),
        encoding: "utf8",
        env: { ...process.env, PYTHONPATH: path.join(root, "backend") },
      },
    ),
  )
  const config = path.join(scratch, "config.json")
  const env = {
    ...process.env,
    PYTHONPATH: path.join(root, "backend"),
    LELE_ACCOUNTS_CONFIG: config,
    LELE_PLUGIN_ROOT: path.join(scratch, "runtime"),
    LELE_PLUGIN_SOCKET_ROOT: path.join(scratch, "sock"),
    LELE_PLUGIN_VAULT_KEY: path.join(scratch, "vault"),
    LELE_SURFACE: "parent",
  }
  start(["deploy/plugin_runtime.py", "--config", config], env, "worker")
  start(
    [
      "-m",
      "uvicorn",
      "lele_growth.accounts_app:create_from_env",
      "--factory",
      "--host",
      "127.0.0.1",
      "--port",
      String(parentPort),
    ],
    env,
    "parent",
  )
  await ready(origin)

  const desktop = await chromium.launch()
  browsers.push(desktop)
  await require("./zhishudali_reading.cjs")({
    desktop, webkit, origin, childId: fixture.childId, checks, watch, mockLibrary, mockCoverCdn,
    signIn, screenshot, noOverflow, image, orderRecords, ok, pagination,
  })
  if (process.env.LELE_ZHISHUDALI_READING_ONLY === "1") {
    assert.deepEqual(failures, [])
    return
  }
  if (process.env.LELE_ZHISHUDALI_LIVE_CAPTCHA === "1") {
    await verifyLiveCaptcha(desktop, origin, fixture.childId)
  }
  const firstLogin = await desktop.newPage({ viewport: { width: 1280, height: 800 } })
  watch(firstLogin)
  await mockCoverCdn(firstLogin)
  const unconfigured = mockLibrary(false, { configured: false })
  await firstLogin.route("**/plugins/zhishudali/runtime/**", unconfigured.respond)
  await signIn(firstLogin, origin, fixture.childId)
  const readingNav = firstLogin.locator('[data-view="plugin:zhishudali"]')
  assert.equal(await readingNav.innerText(), "阅读")
  await readingNav.click()
  await firstLogin.getByRole("tablist", { name: "阅读", exact: true }).waitFor()
  await firstLogin.getByRole("button", { name: "记一本", exact: true }).waitFor()
  assert.ok(!unconfigured.seen.includes("auth/captcha"))
  const firstLoginForm = await openLoginTab(firstLogin)
  checks.push("The plugin is named 阅读 in navigation and tabs and keeps the 知书达里 login heading")
  assert.ok(unconfigured.seen.includes("auth/captcha"))
  await noOverflow(firstLogin)
  const rememberOption = firstLoginForm.getByRole("checkbox", { name: "记住账号和密码" })
  assert.equal(await rememberOption.getAttribute("aria-checked"), "false")
  await rememberOption.check()
  await connectLibrary(firstLogin, firstLoginForm)
  const signOutRememberedLogin = async () => {
    await firstLogin.getByRole("button", { name: "图书馆账号，尾号 1234", exact: true }).click()
    await firstLogin.getByRole("button", { name: "退出登录", exact: true }).click()
    return loginPage(firstLogin)
  }
  unconfigured.expireSession()
  await firstLogin.reload()
  await firstLogin.locator('[data-view="plugin:zhishudali"]').click()
  let savedForm = await openLoginTab(firstLogin)
  assert.equal(await firstLogin.getByText("登录状态已失效，请重新登录。", { exact: true }).count(), 0)
  const savedAccount = savedForm.getByLabel("读者证号", { exact: true })
  const savedPassword = savedForm.getByLabel("密码", { exact: true })
  const showPassword = savedForm.getByRole("button", { name: "显示密码", exact: true })
  const hidePassword = savedForm.getByRole("button", { name: "隐藏密码", exact: true })
  assert.equal(await savedAccount.inputValue(), "QA1234")
  assert.equal(await savedPassword.inputValue(), "")
  assert.equal(await savedPassword.getAttribute("placeholder"), "••••••••")
  assert.equal(await rememberOption.getAttribute("aria-checked"), "true")
  assert.ok(!unconfigured.seen.includes("auth/reveal-password"))
  await showPassword.click()
  await hidePassword.waitFor()
  assert.equal(await savedPassword.getAttribute("type"), "text")
  assert.equal(await savedPassword.inputValue(), unconfigured.rememberedPassword())
  await hidePassword.click()
  assert.equal(await savedPassword.getAttribute("type"), "password")
  assert.equal(await savedPassword.inputValue(), "")
  await showPassword.click()
  await hidePassword.waitFor()
  await savedAccount.fill("QA9999")
  assert.equal(await savedPassword.getAttribute("type"), "password")
  assert.equal(await savedPassword.inputValue(), "")
  await savedAccount.fill("QA1234")
  const savedCode = savedForm.getByLabel("图片验证码", { exact: true })
  assert.equal(await savedCode.inputValue(), "")
  const savedLogin = firstLogin.getByRole("button", { name: "登录", exact: true })
  for (const error of [
    { code: "LOGIN_CAPTCHA_REJECTED", message: "验证码不正确或已失效，请重新输入。" },
    { code: "LOGIN_TIMEOUT", message: "图书馆登录服务响应超时，请稍后再试。" },
    { code: "LOGIN_UNCONFIRMED", message: "暂时无法确认图书馆登录结果，请稍后再试。" },
  ]) {
    const beforeRefresh = unconfigured.seen.filter((key) => key === "auth/captcha").length
    const beforeLogin = unconfigured.seen.filter((key) => key === "auth/login").length
    await firstLogin.route("**/plugins/zhishudali/runtime/auth/login", (route) =>
      route.fulfill({ json: { ok: false, error } }), { times: 1 })
    await savedCode.fill("AB123")
    await savedLogin.click()
    await firstLogin.getByText(error.message).waitFor()
    await savedForm.getByRole("img", { name: "图书馆图片验证码" }).waitFor()
    assert.equal(unconfigured.seen.filter((key) => key === "auth/captcha").length, beforeRefresh + 1)
    // The one intercepted POST must not be followed by another login to the mock library.
    assert.equal(unconfigured.seen.filter((key) => key === "auth/login").length, beforeLogin)
    assert.equal(await savedCode.inputValue(), "")
    assert.equal(await savedAccount.inputValue(), "QA1234")
    assert.equal(await savedPassword.getAttribute("placeholder"), "••••••••")
    assert.equal(await savedLogin.isEnabled(), false)
  }
  checks.push("A rejected CAPTCHA or timed-out login refreshes the challenge and preserves the saved login without resubmitting")
  const timeout = { code: "LOGIN_TIMEOUT", message: "图书馆登录服务响应超时，请稍后再试。" }
  const unavailable = { code: "CAPTCHA_ENDPOINT_UNAVAILABLE", message: "图书馆的验证码服务暂不可用，请稍后刷新验证码。" }
  for (const [endpoint, error] of [["login", timeout], ["captcha", unavailable]]) {
    await firstLogin.route(`**/plugins/zhishudali/runtime/auth/${endpoint}`, (route) =>
      route.fulfill({ json: { ok: false, error } }), { times: 1 })
  }
  await savedCode.fill("AB123")
  await savedLogin.click()
  await firstLogin.getByText(`${timeout.message} ${unavailable.message}`).waitFor()
  assert.equal(await savedLogin.isEnabled(), false)
  await savedForm.getByRole("button", { name: "刷新验证码" }).click()
  await savedForm.getByRole("img", { name: "图书馆图片验证码" }).waitFor()
  assert.equal(await firstLogin.getByText(timeout.message).count(), 0)
  checks.push("A failed CAPTCHA refresh keeps the login timeout visible until manual recovery")
  await savedCode.fill("AB123")
  await showPassword.click()
  await hidePassword.waitFor()
  await firstLogin.getByRole("button", { name: "登录", exact: true }).click()
  await firstLogin.getByRole("button", { name: /南风古灶的故事/ }).waitFor()
  savedForm = await signOutRememberedLogin()
  await rememberOption.click()
  await savedForm.getByPlaceholder("请输入密码").waitFor()
  assert.equal(await rememberOption.getAttribute("aria-checked"), "false")
  assert.ok(unconfigured.seen.includes("auth/forget-login"))
  await firstLogin.reload()
  await firstLogin.locator('[data-view="plugin:zhishudali"]').click()
  savedForm = await openLoginTab(firstLogin)
  assert.equal(await savedForm.getByLabel("读者证号", { exact: true }).inputValue(), "")
  assert.equal(await rememberOption.getAttribute("aria-checked"), "false")
  await firstLogin.close()
  checks.push("First login uses card, password and CAPTCHA only, then opens the library workspace")
  checks.push("Remembered library passwords reveal on demand, hide again, clear when the card changes, and use the saved credential at login")
  checks.push("After session expiry the login tab omits redundant notices and unchecking clears the remembered login")

  const page = await desktop.newPage({ viewport: { width: 1280, height: 800 } })
  watch(page)
  await mockCoverCdn(page)
  await signIn(page, origin, fixture.childId)
  const mock = mockLibrary(false, {
    failFirstNextPage: true, holdFirstFavoriteAdd: true, favoritesInitially: favoriteRecords,
  })
  await page.route("**/plugins/zhishudali/runtime/auth/captcha", mock.respond)
  const realResult = page.waitForResponse((response) =>
    response.url().endsWith("/plugins/zhishudali/runtime/auth/status"),
  )
  await page.locator('[data-view="plugin:zhishudali"]').click()
  const real = await (await realResult).json()
  assert.equal(real.data?.status, "unbound", JSON.stringify(real))
  assert.equal(real.data.configured, true)
  const denied = await page.evaluate(
    async ({ childId, releaseId, revision }) => {
      const prefix = `/api/children/${childId}/plugins/zhishudali/runtime/`
      const headers = { "X-Plugin-Release": releaseId, "X-Plugin-Frontend-Api": "1.1" }
      const response = await fetch(`${prefix}binding/${revision + 1}/member/cart`, { headers })
      return response.json()
    },
    { ...fixture, revision: real.data.bindingRevision },
  )
  assert.equal(denied.error?.code, "BINDING_CHANGED", JSON.stringify(denied))
  checks.push("Exact package installed and authenticated status returned by the Python worker")

  await page.route("**/plugins/zhishudali/runtime/**", mock.respond)
  const login = await openLoginTab(page)
  assert.equal(mock.seen.filter((path) => path === "auth/captcha").length, 1)
  const cardInput = login.getByLabel("读者证号", { exact: true })
  await cardInput.fill("QA1234")
  await login.getByLabel("图片验证码", { exact: true }).fill("旧值")
  const refreshCaptcha = login.getByRole("button", { name: "刷新验证码", exact: true })
  const captchaError = "图书馆的验证码服务暂不可用，请稍后刷新验证码。"
  await page.route("**/plugins/zhishudali/runtime/auth/captcha", (route) =>
    route.fulfill({ json: { ok: false, error: { code: "CAPTCHA_ENDPOINT_UNAVAILABLE", message: captchaError } } }),
    { times: 1 },
  )
  await refreshCaptcha.click()
  await page.getByText(captchaError).waitFor()
  assert.equal(await login.getByRole("img", { name: "图书馆图片验证码" }).count(), 0)
  assert.equal(await login.getByLabel("图片验证码", { exact: true }).inputValue(), "")
  assert.equal(await cardInput.inputValue(), "QA1234")
  assert.equal(await page.getByRole("button", { name: "登录", exact: true }).isEnabled(), false)
  await refreshCaptcha.click()
  await login.getByRole("img", { name: "图书馆图片验证码" }).waitFor()
  assert.equal(await page.getByText(captchaError).count(), 0)
  assert.equal(mock.seen.filter((path) => path === "auth/captcha").length, 2)
  assert.equal(await login.getByLabel("图片验证码", { exact: true }).inputValue(), "")
  assert.equal(await cardInput.inputValue(), "QA1234")
  await noOverflow(page)
  await screenshot(page, "pc-login")
  await page.setViewportSize({ width: 1024, height: 768 })
  await connectLibrary(page, login)
  checks.push("CAPTCHA errors and refresh preserve the entered reader card")
  await verifyDirectCover(page, mock)
  const initialCategory = page.getByRole("button", { name: "文学", exact: true })
  await initialCategory.waitFor()
  assert.equal(await initialCategory.getAttribute("aria-current"), "page")
  assert.ok(!mock.seen.includes("catalog/libraries"))
  await verifyFindPagination(page, mock, { retry: true })
  checks.push(
    "PC starts in category A, prefetches the next page before the list end, preserves results on error and retries once",
  )
  await page.setViewportSize({ width: 1172, height: 891 })
  await verifyFindLayout(page)
  await verifyFindTouchGestures(page)
  await noOverflow(page)
  await screenshot(page, "pc-find")
  await page.setViewportSize({ width: 1106, height: 891 })
  await page.getByRole("button", { name: "图书馆账号，尾号 1234", exact: true }).click()
  const desktopAccount = page.getByRole("dialog", { name: "图书馆账号" })
  await desktopAccount.getByText("****1234", { exact: true }).waitFor()
  assert.equal(await desktopAccount.evaluate((dialog) => getComputedStyle(dialog).width), "416px")
  assert.equal(await desktopAccount.getByText("已登录", { exact: true }).count(), 0)
  const desktopSignOut = desktopAccount.getByRole("button", { name: "退出登录", exact: true })
  assert.equal(await desktopSignOut.getAttribute("data-variant"), "outline")
  await screenshot(page, "pc-library-account")
  await page.keyboard.press("Escape")
  await desktopAccount.waitFor({ state: "hidden" })
  await page.setViewportSize({ width: 1172, height: 891 })
  checks.push("Desktop opens a compact account dialog with the reader card and sign-out action")
  const hotSort = page.getByRole("radio", { name: "最热", exact: true })
  await hotSort.click()
  assert.equal(await hotSort.getAttribute("aria-checked"), "true")
  await page.getByRole("button", { name: /南风古灶的故事/ }).waitFor()
  await verifyFindLayout(page)
  checks.push("The main yellow highlight follows the selected catalog sort button")
  checks.push(
    "Desktop catalog aligns search and sort controls, enlarges borderless covers and displays stock alone",
  )
  checks.push("The catalog panel has four rounded corners and omits the redundant header labels")
  checks.push(
    "Chromium touch gestures scroll the catalog vertically with a fixed horizontal position",
  )
  checks.push("PC reading homepage loads no CAPTCHA until the library login tab opens, then supports refresh and login")

  await desktopFlow(page, mock)
  assert.ok(mock.seen.includes("catalog/libraries"))
  await page.setViewportSize({ width: 1440, height: 900 })
  await noOverflow(page)
  checks.push("PC search, detail focus, favorites, cart, zero-fee checkout, cleanup and logistics")
  checks.push("PC search uses cart-style rows with stock in plain text and reset before submit")
  checks.push("PC favorites show a row skeleton and preserve other books through failed and successful removal")
  checks.push("Checkout skeleton, retry, shared book metadata, address picker and responsive coupon field")
  checks.push("PC orders show filters below the heading, two-book previews, filter-specific results and retry")
  await verifyCouponClaims(page)

  const recovery = await desktop.newPage({ viewport: { width: 1440, height: 900 } })
  recovery.on("pageerror", (error) => failures.push(error.message))
  const recoveryMock = mockLibrary(true, { cartInitially: true })
  await recovery.route("**/plugins/zhishudali/runtime/**", recoveryMock.respond)
  await mockCoverCdn(recovery)
  await signIn(recovery, origin, fixture.childId)
  await verifyMemberRecovery(recovery, recoveryMock, fixture.childId)
  await verifySubmissionRecovery(recovery, recoveryMock, fixture.childId)
  await verifyUndeliveredQuote(recovery, recoveryMock, fixture.childId)
  await verifyDelayedReceiptRedirect(recovery, recoveryMock)
  await verifyUnknownReceiptCount(recovery, recoveryMock, fixture.childId)
  await verifyCheckoutMemberBlock(recovery, recoveryMock, fixture.childId)
  await verifySavedAddressSelection(recovery, recoveryMock)
  await verifyIndependentMemberTargets(recovery, fixture.childId)
  await recovery.close()
  checks.push("Current endpoint errors leave the cart usable, lost removal results query the original receipt")
  checks.push("Reload after an ambiguous order queries the original quote ID and only retries cart cleanup")
  checks.push("A restored undelivered quote is checked until the server closes it, then clears without a submission")
  checks.push("Two outstanding member receipts survive reload while an unrelated cart row remains selectable for checkout")

  const tablet = await webkit.launch()
  browsers.push(tablet)
  const ipad = await tablet.newPage({
    viewport: { width: 820, height: 1180 },
    hasTouch: true,
    isMobile: true,
  })
  watch(ipad)
  await mockCoverCdn(ipad)
  const ipadMock = mockLibrary(false, { favoritesInitially: favoriteRecords })
  await ipad.route("**/plugins/zhishudali/runtime/**", ipadMock.respond)
  await signIn(ipad, origin, fixture.childId)
  await ipad.locator('[data-view="plugin:zhishudali"]').click()
  const ipadLogin = await openLoginTab(ipad)
  await noOverflow(ipad)
  await screenshot(ipad, "ipad-login-portrait")
  await ipad.setViewportSize({ width: 1180, height: 820 })
  await noOverflow(ipad)
  await screenshot(ipad, "ipad-login-landscape")
  await ipad.setViewportSize({ width: 1024, height: 768 })
  await connectLibrary(ipad, ipadLogin, { touch: true })
  await verifyDirectCover(ipad, ipadMock)
  await verifyFindPagination(ipad, ipadMock)
  await verifyFindLayout(ipad)
  const ipadScroll = await ipad.locator(".zsd-find-results").evaluate((element) => {
    element.scrollTo(140, 140)
    const axes = { left: element.scrollLeft, top: element.scrollTop }
    element.scrollTo(0, 0)
    return axes
  })
  assert.deepEqual(ipadScroll, { left: 0, top: 140 })
  await ipad.setViewportSize({ width: 820, height: 1180 })
  await verifyFindLayout(ipad)
  await noOverflow(ipad)
  await screenshot(ipad, "ipad-portrait")
  const categoryPicker = ipad.getByRole("button", { name: /^图书分类，当前/ })
  assert.equal((await categoryPicker.textContent())?.trim(), "图书分类")
  await categoryPicker.tap()
  const picker = ipad.getByRole("dialog", { name: "图书分类" })
  assert.equal(
    await picker.getByRole("button", { name: "文学", exact: true }).getAttribute("aria-current"),
    "page",
  )
  const nextCategory = ipad.waitForResponse((response) => response.url().endsWith("/catalog/find"))
  await picker.getByRole("button", { name: "历史地理", exact: true }).tap()
  await picker.waitFor({ state: "hidden" })
  await nextCategory
  assert.deepEqual(ipadMock.findRequests.at(-1), {
    classno: "B",
    keyword: "",
    sort: "new",
    page: 1,
    pageSize: 20,
  })
  checks.push(
    "iPad WebKit starts in category A, prefetches the next page before the list end and can switch category",
  )
  await ipad.setViewportSize({ width: 1180, height: 820 })
  await verifyFindLayout(ipad)
  await noOverflow(ipad)
  await screenshot(ipad, "ipad-landscape")
  await ipad.setViewportSize({ width: 768, height: 1024 })
  await verifyFindLayout(ipad)
  await noOverflow(ipad)
  await ipad.setViewportSize({ width: 1024, height: 768 })
  await noOverflow(ipad)
  checks.push(
    "iPad WebKit fixes the catalog to vertical scrolling and preserves the layout in both orientations",
  )
  await ipad.setViewportSize({ width: 768, height: 1024 })
  await ipad.getByRole("tab", { name: "全库搜索", exact: true }).tap()
  const ipadSearchRow = await verifySearchList(ipad, "ipad-search-portrait")
  await ipadSearchRow.getByRole("button", { name: "加入借书车", exact: true }).tap()
  await ipad.getByText("已加入借书车 1 册。", { exact: true }).waitFor()
  checks.push("iPad WebKit search keeps rows readable and can add a book directly")
  await ipad.getByRole("tab", { name: "我的", exact: true }).tap()
  await ipad.getByRole("button", { name: "收藏", exact: true }).tap()
  await verifyFavoritesLayout(ipad, "ipad-favorites-portrait")
  checks.push("iPad WebKit favorites uses uniform covers and fits the stock and action in each row")
  await ipad.getByRole("button", { name: "借书车", exact: true }).tap()
  await ipad.getByRole("checkbox", { name: /全选/ }).first().check()
  await ipad.getByRole("button", { name: "确认借书", exact: true }).tap()
  const ipadCheckout = ipad.locator(".zsd-checkout-page")
  await verifyBookCopy(ipadCheckout.locator(".zsd-checkout-book .zsd-cart-copy"))
  await ipadCheckout.locator(".zsd-address-title").getByRole("button", { name: "更改地址" }).waitFor()
  await noOverflow(ipad)
  await screenshot(ipad, "ipad-checkout-portrait")
  checks.push("iPad WebKit checkout keeps the address action and book metadata visible without overflow")
  await ipad.getByRole("button", { name: "返回借书车", exact: true }).tap()
  await ipad.getByRole("button", { name: "我的订单", exact: true }).tap()
  await verifyOrders(ipad, { portrait: true })
  checks.push("iPad WebKit orders show filters below the heading and return from logistics to the expanded order")
  const accountButton = ipad.getByRole("button", { name: "图书馆账号，尾号 1234", exact: true })
  assert.equal(await accountButton.innerText(), "1234")
  assert.equal(await accountButton.locator('svg[aria-hidden="true"]').count(), 1)
  const accountStyle = await accountButton.evaluate((button) => {
    const style = getComputedStyle(button)
    return { border: style.borderTopColor, background: style.backgroundColor, shadow: style.boxShadow }
  })
  assert.deepEqual(accountStyle, { border: "rgba(0, 0, 0, 0)", background: "rgba(0, 0, 0, 0)", shadow: "none" })
  await accountButton.tap()
  const account = ipad.getByRole("dialog", { name: "图书馆账号" })
  await account.getByText("****1234", { exact: true }).waitFor()
  assert.equal(await account.getByText("已登录", { exact: true }).count(), 0)
  assert.equal(await account.getByRole("button", { name: "重新连接", exact: true }).count(), 0)
  const signOut = account.getByRole("button", { name: "退出登录", exact: true })
  await noOverflow(ipad)
  await screenshot(ipad, "ipad-library-account")
  assert.equal(ipadMock.seen.filter((route) => route === "auth/disconnect").length, 0)
  await signOut.tap()
  const relogin = await loginPage(ipad)
  assert.equal(await relogin.getByLabel("读者证号").inputValue(), "")
  assert.equal(ipadMock.seen.filter((route) => route === "auth/disconnect").length, 1)
  assert.equal(await ipad.getByText("已退出图书馆账号。", { exact: true }).count(), 0)
  checks.push(
    "iPad WebKit shows the reader card and returns directly to library login after one sign-out tap",
  )

  assert.ok(!mock.seen.includes("catalog/cover") && !ipadMock.seen.includes("catalog/cover"))
  checks.push("Chromium and iPad WebKit use direct allowlisted cover requests with no referrer")
  assert.deepEqual(failures, [])
}

async function desktopFlow(page, mock) {
  await page.setViewportSize({ width: 1580, height: 829 })
  await page.getByRole("tab", { name: "全库搜索", exact: true }).click()
  await verifySearchList(page, "pc-search-results")
  const searchForm = page.getByRole("search", { name: "全库搜索" })
  const keyword = searchForm.getByLabel("关键词")
  await searchForm.getByRole("button", { name: "重置", exact: true }).click()
  assert.equal(await keyword.inputValue(), "")
  await page.locator(".zsd-search-list").waitFor({ state: "detached" })
  await keyword.fill("南风古灶")
  await keyword.press("Enter")
  const match = page.getByRole("button", { name: /南风古灶的故事/ })
  await match.click()
  const detail = page.getByRole("dialog", { name: "图书详情" })
  await detail.getByRole("heading", { name: "作品简介", exact: true }).waitFor()
  await detail.getByRole("heading", { name: "出版信息", exact: true }).waitFor()
  await detail.getByText("走进一座仍在使用的岭南古窑。").waitFor()
  await detail.getByText("预借书库 · 可借 3 本").waitFor()
  await detail.getByText("索书号", { exact: true }).waitFor()
  await detail.getByText("暂无记录", { exact: true }).waitFor()
  const addFavorite = detail.getByRole("button", { name: "加入收藏", exact: true })
  try {
    await addFavorite.click()
    const addFavoriteButton = await addFavorite.elementHandle()
    assert.ok(addFavoriteButton)
    await page.waitForFunction((button) => button.disabled, addFavoriteButton)
    assert.equal(await page.getByText("操作结果待核对").count(), 0)
    assert.equal(await page.getByRole("button", { name: "正在核对…" }).count(), 0)
  } finally {
    mock.releaseFavoriteAdd()
  }
  await detail.getByRole("button", { name: "取消收藏", exact: true }).click()
  await detail.getByRole("button", { name: "加入收藏", exact: true }).waitFor()
  await detail.getByRole("button", { name: "加入借书车", exact: true }).click()
  await page.getByText("已加入借书车 1 册。", { exact: true }).waitFor()
  assert.equal(await detail.getByText(/已加入借书车|操作结果待核对/).count(), 0)
  await page.keyboard.press("Escape")
  await detail.waitFor({ state: "hidden" })
  await page.waitForFunction(() =>
    document.activeElement?.getAttribute("aria-label")?.includes("南风古灶的故事"),
  )
  await page.getByRole("tab", { name: "我的", exact: true }).click()
  await page.setViewportSize({ width: 1630, height: 891 })
  await verifyFavorites(page)
  await page.setViewportSize({ width: 1580, height: 829 })
  await openOrdersWithRetry(page)
  await verifyOrders(page)
  await verifyLoanRenewalToast(page)
  await page.getByRole("button", { name: "借书车", exact: true }).click()
  await page.setViewportSize({ width: 1350, height: 829 })
  const personal = page.getByRole("tabpanel", { name: "我的", exact: true })
  await verifyBookCopy(personal.locator(".zsd-cart-row .zsd-cart-copy"))
  await page.getByRole("checkbox", { name: /全选/ }).first().check()
  await verifyCheckoutReview(page)
  await confirmCheckout(page)
  await page.getByRole("button", { name: "重试清理借书车", exact: true }).first().click()
  await page.getByText("本次选中的图书已移出借书车。", { exact: true }).first().waitFor()
  assert.equal(mock.submits(), 1)
  await page.getByRole("button", { name: "返回借书车", exact: true }).click()
}

async function verifyFavoritesLayout(page, screenshotName) {
  const rows = page.locator(".zsd-favorite-list > article")
  await page.getByText("共 4 种图书", { exact: true }).waitFor()
  assert.equal(await rows.count(), favoriteRecords.length)
  assert.equal(await rows.nth(1).locator(".zsd-cart-stock").textContent(), "暂不可借")
  const cover = await rows.first().locator(".zsd-cover").boundingBox()
  assert.ok(cover && cover.width === 56 && cover.height === 84)
  assert.equal(await rows.first().evaluate((row) => getComputedStyle(row).borderBottomWidth), "1px")
  assert.equal(await rows.last().evaluate((row) => getComputedStyle(row).borderBottomWidth), "0px")
  assert.ok(await rows.first().evaluate((row) => row.scrollWidth <= row.clientWidth + 1))
  await noOverflow(page)
  await page.locator('[data-slot="toast-close"]:visible').first().waitFor({ state: "hidden" })
  await screenshot(page, screenshotName)
  return rows
}

async function verifyFavorites(page) {
  let finishLoading
  const loading = new Promise((resolve) => { finishLoading = resolve })
  await page.route(/\/member\/favorites$/, async (route) => {
    await loading
    await route.fallback()
  }, { times: 1 })
  try {
    await page.getByRole("button", { name: "收藏", exact: true }).click()
    await page.getByRole("status", { name: "正在读取收藏", exact: true })
      .locator(".zsd-cart-skeleton-cover").first().waitFor()
  } finally {
    finishLoading()
  }
  const rows = await verifyFavoritesLayout(page, "pc-favorites")
  const firstTitle = favoriteRecords[0].title
  const remove = rows.first().getByRole("button", { name: `取消收藏《${firstTitle}》`, exact: true })
  const otherRow = await rows.nth(1).elementHandle()
  const removeError = "暂时无法取消收藏，请重试。"
  let finishRemoving
  const removing = new Promise((resolve) => { finishRemoving = resolve })
  await page.route(/\/member\/favorites\/remove$/, async (route) => {
    await removing
    await route.fulfill({ json: { ok: false, error: { code: "VALIDATION_ERROR", message: removeError } } })
  }, { times: 1 })
  try {
    await remove.click()
    await rows.first().locator('button[aria-busy="true"]').waitFor()
    assert.equal(await rows.count(), 4)
    assert.equal(await rows.nth(1).locator('button[aria-busy="true"]').count(), 0)
  } finally {
    finishRemoving()
  }
  await page.getByRole("alert").getByText(removeError, { exact: true }).waitFor()
  assert.equal(await rows.count(), 4)
  await remove.click()
  await page.getByText("共 3 种图书", { exact: true }).waitFor()
  assert.equal(await remove.count(), 0)
  assert.ok(await otherRow.evaluate((row) => row.isConnected))

  const open = rows.first().getByRole("button", { name: /查看《.+》馆藏/ })
  await open.click()
  const detail = page.getByRole("dialog", { name: "图书详情" })
  await detail.waitFor()
  await page.keyboard.press("Escape")
  await detail.waitFor({ state: "hidden" })
  await page.waitForFunction((button) => document.activeElement === button, await open.elementHandle())
}

async function verifyCouponClaims(page) {
  const claimable = {
    id: "32",
    title: "智能立库免邮券",
    libraryCode: SMART,
    libraryName: "智能立库",
    beginDate: coupon.beginDate,
    endDate: coupon.endDate,
    stock: 3,
    claimed: 0,
    limit: 1,
    status: "eligible",
  }
  const last = { ...claimable, id: "33", title: "限量免邮券", stock: 1 }
  const owned = {
    ...coupon, id: claimable.id, title: claimable.title, libraryCode: SMART, libraryName: claimable.libraryName,
  }
  const expired = { ...coupon, id: "34", title: "已过期免邮券", endDate: "2020-12-31", status: "expired" }
  const soldOutError = "本期优惠券已领完。"
  let claimEnabled = false
  let available = [claimable, last]
  let mine = [coupon, expired]
  const claims = []
  let finishClaim
  const claiming = new Promise((resolve) => { finishClaim = resolve })
  const routePath = /\/member\/coupons(?:\/claim)?$/
  const respond = async (route) => {
    const request = route.request()
    if (request.url().endsWith("/member/coupons")) {
      assert.equal(request.method(), "GET")
      return route.fulfill({ json: ok({
        claimEnabled, available, mine,
        counts: {
          available: available.filter((item) => item.status === "eligible").length,
          mine: mine.filter((item) => item.status === "usable").reduce((count, item) => count + item.remaining, 0),
        },
      }) })
    }
    assert.equal(request.method(), "POST")
    const input = request.postDataJSON()
    assert.match(input.operationId, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i)
    assert.deepEqual(input, { id: input.id, operationId: input.operationId })
    claims.push(input.id)
    if (input.id === last.id) {
      available = available.map((item) => item.id === last.id ? { ...item, stock: 0, status: "sold_out" } : item)
      return route.fulfill({ json: { ok: false, error: { code: "COUPON_UNAVAILABLE", message: soldOutError } } })
    }
    assert.equal(input.id, claimable.id)
    await claiming
    available = available.map((item) => item.id === claimable.id
      ? { ...item, stock: 2, claimed: 1, status: "limit_reached" }
      : item)
    mine = [...mine, owned]
    return route.fulfill({ json: ok({ ok: true }) })
  }
  await page.route(routePath, respond)
  const section = page.locator(".zsd-coupons")
  const ticket = (title) => section.locator(".zsd-coupon-ticket").filter({
    has: page.getByRole("heading", { name: title, exact: true }),
  })
  const couponsButton = page.getByRole("button", { name: "优惠券", exact: true })
  const first = ticket(claimable.title)
  const claim = first.getByRole("button", { name: "领取「智能立库免邮券」", exact: true })
  try {
    await couponsButton.click()
    await first.getByText("小程序领取", { exact: true }).waitFor()
    assert.equal(await claim.count(), 0)
    claimEnabled = true
    await page.getByRole("button", { name: "借书车", exact: true }).click()
    await couponsButton.click()
    await claim.waitFor()
    const stock = first.getByText("剩余3张", { exact: true })
    const [cardBox, claimBox, stockBox, titleBox, libraryBox] = await Promise.all([
      first.boundingBox(),
      claim.boundingBox(),
      stock.boundingBox(),
      first.getByRole("heading", { name: claimable.title, exact: true }).boundingBox(),
      first.locator(".zsd-coupon-library").boundingBox(),
    ])
    assert.ok(cardBox && claimBox && stockBox && titleBox && libraryBox)
    assert.ok(cardBox.width >= 520)
    assert.ok(Math.abs(claimBox.y + claimBox.height / 2 - cardBox.y - cardBox.height / 2) <= 1)
    assert.ok(stockBox.y >= claimBox.y + claimBox.height)
    assert.ok(titleBox.y + titleBox.height <= libraryBox.y)
    assert.ok(claimBox.width <= 76)
    assert.ok(await claim.evaluate((button) =>
      parseFloat(getComputedStyle(button).borderRadius) >= button.clientHeight / 2))
    await screenshot(page, "pc-available-coupons")
    const viewport = page.viewportSize()
    assert.ok(viewport)
    try {
      await page.setViewportSize({ ...viewport, width: 390 })
      await claim.waitFor()
      await noOverflow(page)
      assert.ok(await first.evaluate((card) => card.scrollWidth <= card.clientWidth + 1))
      await screenshot(page, "phone-coupons-before-claim")
    } finally {
      await page.setViewportSize(viewport)
    }
    await claim.click()
    assert.equal(await first.getByText("小程序领取", { exact: true }).count(), 0)
    await first.locator('button[aria-busy="true"]').waitFor()
    assert.equal(await claim.textContent(), "领取中…")
    assert.ok(await claim.isDisabled())
    await claim.evaluate((button) => button.click())
    finishClaim()

    await page.getByText("已领取优惠券。", { exact: true }).waitFor()
    await section.getByRole("tab", { name: "可领取 1 种券", exact: true }).waitFor()
    await first.getByText("已达领取上限", { exact: true }).waitFor()
    await first.getByText("剩余2张", { exact: true }).waitFor()
    assert.equal(await claim.count(), 0)
    assert.deepEqual(claims, [claimable.id])

    const mineTab = section.getByRole("tab", { name: "我的券，可用 2 张", exact: true })
    await mineTab.click()
    const ownedTicket = ticket(owned.title)
    await ownedTicket.getByText("1张", { exact: true }).waitFor()
    await ownedTicket.getByText("可用数量", { exact: true }).waitFor()
    assert.equal(await ownedTicket.getByText("可使用", { exact: true }).count(), 0)
    const expiredTicket = ticket(expired.title)
    await expiredTicket.getByText("0张", { exact: true }).waitFor()
    await expiredTicket.getByText("可用", { exact: true }).waitFor()
    assert.equal(await ownedTicket.getByRole("button").count(), 0)
    await screenshot(page, "pc-owned-coupons")
    checks.push("Coupon claims honor the feature flag, submit once, disable while sending, and refresh stock and owned coupons")

    await section.getByRole("tab", { name: "可领取 1 种券", exact: true }).click()
    const lastTicket = ticket(last.title)
    await lastTicket.getByRole("button", { name: "领取「限量免邮券」", exact: true }).click()
    await section.getByRole("alert").getByText(soldOutError, { exact: true }).waitFor()
    await section.getByRole("tab", { name: "可领取 0 种券", exact: true }).waitFor()
    await lastTicket.getByText("已领完", { exact: true }).waitFor()
    assert.equal(await lastTicket.getByRole("button").count(), 0)
    assert.deepEqual(claims, [claimable.id, last.id])
    checks.push("A definitive coupon claim rejection refreshes availability without replaying the claim")
  } finally {
    finishClaim()
    await page.unroute(routePath, respond)
  }
}

async function openOrdersWithRetry(page) {
  let finishLoading
  const pending = new Promise((resolve) => { finishLoading = resolve })
  let finishReceipts
  const pendingReceipts = new Promise((resolve) => { finishReceipts = resolve })
  const loadError = "订单暂时无法读取。"
  const receiptPath = "/checkout/receipts"
  let receiptRequests = 0
  const receiptRoute = async (route) => {
    receiptRequests += 1
    await pendingReceipts
    await route.fulfill({ json: ok({ items: [] }) })
  }
  await page.route(`**${receiptPath}`, receiptRoute)
  await page.route(/\/orders\/history$/, async (route) => {
    await pending
    await route.fulfill({ json: { ok: false, error: { code: "UPSTREAM_UNAVAILABLE", message: loadError } } })
  }, { times: 1 })
  const loading = page.getByRole("status", { name: "正在读取订单", exact: true })
  const receiptSection = page.getByRole("region", { name: "借阅提交回执", exact: true })
  try {
    await page.getByRole("button", { name: "我的订单", exact: true }).click()
    await loading.locator(".zsd-cart-skeleton-cover").first().waitFor()
    assert.equal(await receiptSection.count(), 0, "Receipt lookup should not add a loading section")
    await screenshot(page, "pc-orders-loading")
    finishLoading()
    await page.getByRole("alert").getByText(loadError, { exact: true }).waitFor()
    await loading.waitFor({ state: "detached" })
    await page.getByRole("button", { name: "重试", exact: true }).click()

    const order = page.locator("article.zsd-order").first()
    await order.waitFor()
    const before = await order.boundingBox()
    assert.ok(before)
    assert.equal(await receiptSection.count(), 0)

    const response = page.waitForResponse((response) => response.url().endsWith(receiptPath))
    finishReceipts()
    await (await response).finished()
    assert.equal(await receiptSection.count(), 0)
    assert.equal((await order.boundingBox())?.y, before.y)
    checks.push("Loading an empty borrow receipt list does not add a section or shift the order cards")

    await page.getByRole("button", { name: "收藏", exact: true }).click()
    await page.getByRole("button", { name: "我的订单", exact: true }).click()
    await order.waitFor()
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(receiptRequests, 1, "Reopening orders should reuse the recent receipt query")
    checks.push("Switching back to orders reuses the just completed receipt query")
  } finally {
    finishLoading()
    finishReceipts()
    await page.unroute(`**${receiptPath}`, receiptRoute)
  }
}

async function verifyOrders(page, { portrait = false } = {}) {
  const toolbar = page.locator(".zsd-orders-toolbar")
  const cards = page.locator("article.zsd-order")
  const first = cards.first()
  const books = first.locator(".zsd-order-books > li")
  const expand = first.getByRole("button", { name: "查看全部 5 册", exact: true })
  await toolbar.getByText("共 2 笔订单", { exact: true }).waitFor()
  for (const title of ["借阅单", "还回单"]) {
    const box = await toolbar.getByRole("radio", { name: title, exact: true }).boundingBox()
    assert.ok(box && box.width >= 76, title)
  }
  assert.equal(await books.count(), 2)
  assert.equal(await first.getByText("¥0.00", { exact: true }).count(), 1)
  assert.equal(await cards.nth(1).getByRole("button", { name: "查看物流", exact: true }).count(), 0)
  assert.ok(await cards.nth(1).getByText("运单号 JD-TEST-52", { exact: true }).isVisible())
  const toolbarLayout = () =>
    toolbar.evaluate((element) => {
      const title = element.querySelector("h2").getBoundingClientRect()
      const count = element.querySelector(".zsd-order-count").getBoundingClientRect()
      const types = element.querySelector(".zsd-order-types").getBoundingClientRect()
      const statuses = element.querySelector(".zsd-order-statuses").getBoundingClientRect()
      return {
        countBesideTitle: count.left >= title.right && count.top < title.bottom,
        filtersBelowTitle: Math.min(types.top, statuses.top) >= title.bottom,
        filtersShareRow: statuses.top < types.bottom,
        overflow: element.scrollWidth > element.clientWidth + 1,
      }
    })
  assert.deepEqual(await toolbarLayout(), {
    countBesideTitle: true,
    filtersBelowTitle: true,
    filtersShareRow: true,
    overflow: false,
  })
  if (!portrait) {
    const viewport = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    try {
      const narrowLayout = await toolbarLayout()
      assert.equal(narrowLayout.filtersBelowTitle, true)
      assert.equal(narrowLayout.overflow, false)
    } finally {
      await page.setViewportSize(viewport)
    }
  }
  const cover = await books.first().locator(".zsd-cart-cover").boundingBox()
  assert.ok(cover && cover.width === 56 && cover.height === 84)
  const scrollport = page.locator(".zsd-personal-content").filter({ has: page.locator("article.zsd-order") })
  const scrollportBox = await scrollport.boundingBox()
  const secondTitle = await cards.nth(1).getByRole("heading", { level: 3 }).boundingBox()
  assert.ok(
    scrollportBox && secondTitle && secondTitle.y + secondTitle.height <= scrollportBox.y + scrollportBox.height,
    JSON.stringify({ scrollportBox, secondTitle }),
  )
  await noOverflow(page)
  await page.locator('[data-slot="toast-close"]:visible').first().waitFor({ state: "hidden" })
  await screenshot(page, portrait ? "ipad-orders-portrait" : "pc-orders")

  await toolbar.getByRole("radio", { name: "待付款", exact: true }).click()
  const empty = page.locator(".zsd-illustrated-empty:visible")
  await empty.getByText("暂无待付款的借阅单", { exact: true }).waitFor()
  const illustration = empty.locator(".zsd-empty-art svg")
  assert.equal(await illustration.getAttribute("viewBox"), "0 0 1988 1024")
  assert.equal((await illustration.boundingBox())?.width, 240)
  await toolbar.getByRole("radio", { name: "还回单", exact: true }).click()
  await empty.getByText("暂无待付款的还回单", { exact: true }).waitFor()
  await toolbar.getByRole("radio", { name: "已完成", exact: true }).click()
  await cards.getByText("订单号 QILE-TEST-53", { exact: true }).waitFor()
  await toolbar.getByRole("radio", { name: "全部", exact: true }).click()
  const pickupOrder = cards.filter({ hasText: "订单号 QILE-TEST-54" })
  await pickupOrder.getByText("待取件", { exact: true }).waitFor()
  if (!portrait) await screenshot(page, "pc-return-awaiting-pickup")
  await toolbar.getByRole("radio", { name: "借阅单", exact: true }).click()
  const selected = toolbar.getByRole("radio", { name: "待收货", exact: true })
  await selected.click()
  await expand.click()
  assert.equal(await books.count(), 5)
  const collapse = first.getByRole("button", { name: "收起书单", exact: true })
  assert.equal(await collapse.getAttribute("aria-expanded"), "true")
  assert.equal(await collapse.evaluate((element) => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)")

  const tracking = first.locator("header").getByRole("button", { name: "查看物流", exact: true })
  const position = await scrollport.evaluate((element) => {
    element.scrollTop = 8
    return element.scrollTop
  })
  await tracking.click()
  const logistics = page.getByRole("dialog", { name: "订单物流" })
  await logistics.getByText("已到佛山转运中心", { exact: true }).waitFor()
  if (!portrait) await screenshot(page, "pc-logistics")
  await logistics.getByRole("button", { name: "关闭订单物流", exact: true }).click()
  await logistics.waitFor({ state: "hidden" })
  await page.waitForFunction((button) => document.activeElement === button, await tracking.elementHandle())
  assert.equal(await scrollport.evaluate((element) => element.scrollTop), position)
  assert.equal(await selected.getAttribute("aria-checked"), "true")
  assert.equal(await books.count(), 5)
  await collapse.click()
  assert.equal(await books.count(), 2)
  assert.equal(await expand.getAttribute("aria-expanded"), "false")
}

async function verifyLoanRenewalToast(page) {
  const loan = {
    barcode: "FS-TOAST-1", title: "续借测试书", author: "验收作者", volume: "1:1",
    cover: book.cover, loanDate: "2026-01-01", dueDate: "2026-03-01", renewCount: 1, status: "renewed",
  }
  const readPath = "**/member/loans"
  const renewPath = "**/member/loans/renew"
  const failure = "超过最大可续借次数，不能续借。"
  const summary = "续借失败 1 册。"
  await page.route(readPath, (route) => route.fulfill({ json: ok({ items: [loan], maxRenewBatch: 40 }) }))
  await page.route(renewPath, (route) => route.fulfill({ json: ok({
    items: [{ barcode: loan.barcode, state: "failed", message: failure }], pendingTargets: [],
  }) }))
  try {
    await page.getByRole("button", { name: "当前借阅", exact: true }).click()
    const pane = page.locator(".zsd-loans:visible")
    await pane.getByRole("heading", { name: loan.title, exact: true }).waitFor()
    const badge = await pane.getByText("已续借", { exact: true }).boundingBox()
    assert.ok(badge && badge.height >= 28)
    const cover = pane.locator(".zsd-loan-cover img")
    assert.equal(await cover.evaluate((element) => getComputedStyle(element).objectFit), "cover")
    await pane.getByRole("checkbox", { name: "全选" }).check()
    await pane.getByRole("button", { name: "续借", exact: true }).click()
    const toast = page.locator('li[data-state="open"]').filter({ hasText: summary })
    await toast.getByText(summary, { exact: true }).waitFor()
    await pane.getByText(failure, { exact: true }).waitFor()
    assert.equal(await pane.getByText(summary, { exact: true }).count(), 0)
    await toast.getByRole("button", { name: "关闭通知" }).click()
    checks.push("Current loans show readable covers and statuses, omit single-volume codes, and use the host toast for renewal results")
  } finally {
    await page.unroute(readPath)
    await page.unroute(renewPath)
  }
}

async function verifySearchList(page, screenshotName) {
  const form = page.getByRole("search", { name: "全库搜索" })
  const reset = form.getByRole("button", { name: "重置", exact: true })
  const submit = form.getByRole("button", { name: "搜索", exact: true })
  const [resetBox, submitBox] = await Promise.all([reset.boundingBox(), submit.boundingBox()])
  assert.ok(resetBox && submitBox && resetBox.x + resetBox.width <= submitBox.x)
  await form.getByLabel("关键词").fill("南风古灶")
  await submit.click()

  const list = page.locator(".zsd-search-list")
  const rows = list.locator("article")
  const row = rows.first()
  await row.getByRole("button", { name: /南风古灶的故事/ }).waitFor()
  assert.equal(await rows.count(), 5)
  assert.deepEqual(await row.locator(".zsd-cart-stock").allTextContents(), [
    "预借书库 · 可借 3 册",
    "智能立库 · 可借 3 册",
  ])
  assert.deepEqual(await row.locator(".zsd-cart-copy > span").allTextContents(), [
    book.author,
    `${book.publisher} · ${book.year}`,
  ])
  const geometry = await row.evaluate((element) => {
    const cover = element.querySelector(".zsd-cover").getBoundingClientRect()
    const action = element.querySelector(".zsd-search-add").getBoundingClientRect()
    return {
      width: cover.width,
      height: cover.height,
      centerDifference: Math.abs(cover.y + cover.height / 2 - (action.y + action.height / 2)),
    }
  })
  assert.ok(Math.abs(geometry.width - 56) < 0.001 && Math.abs(geometry.height - 84) < 0.001, JSON.stringify(geometry))
  assert.ok(geometry.centerDifference <= 1)
  assert.equal(await row.evaluate((element) => getComputedStyle(element).borderBottomWidth), "1px")
  assert.equal(await rows.last().evaluate((element) => getComputedStyle(element).borderBottomWidth), "0px")
  assert.ok(await list.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
  await noOverflow(page)
  await screenshot(page, screenshotName)
  return row
}

async function verifyBookCopy(copy) {
  await copy.getByRole("heading", { name: book.title, exact: true }).waitFor()
  assert.deepEqual(await copy.locator(":scope > span").allTextContents(), [
    book.author,
    `${book.publisher} · ${book.year}`,
  ])
}

async function verifyCheckoutReview(page) {
  let finishLoading
  const pendingContext = new Promise((resolve) => { finishLoading = resolve })
  const loadError = "借书信息暂时无法读取。"
  await page.route(/\/checkout\/context$/, async (route) => {
    await pendingContext
    await route.fulfill({ json: { ok: false, error: { code: "UPSTREAM_UNAVAILABLE", message: loadError } } })
  }, { times: 1 })
  const checkout = page.locator(".zsd-checkout-page")
  const loading = checkout.getByRole("status", { name: "正在读取借书确认信息" })
  try {
    await page.getByRole("button", { name: "确认借书", exact: true }).click()
    await loading.locator(".zsd-checkout-book .zsd-cart-skeleton-cover").waitFor()
    assert.ok(await checkout.getByRole("button", { name: "提交订单" }).isDisabled())
    await screenshot(page, "pc-checkout-loading")
  } finally {
    finishLoading()
  }
  await checkout.getByRole("alert").getByText(loadError, { exact: true }).waitFor()
  await loading.waitFor({ state: "detached" })
  await checkout.getByRole("button", { name: "重试", exact: true }).click()
  await verifyBookCopy(checkout.locator(".zsd-checkout-book .zsd-cart-copy"))

  const card = checkout.getByRole("region", { name: "收货地址" })
  const row = card.locator(".zsd-address-title")
  const change = row.getByRole("button", { name: "更改地址", exact: true })
  assert.equal(await card.getByRole("heading", { name: "收货地址", exact: true }).count(), 0)
  const recipientBox = await row.getByText(address.name, { exact: false }).boundingBox()
  const changeBox = await change.boundingBox()
  assert.ok(recipientBox && changeBox)
  assert.ok(Math.abs((recipientBox.y + recipientBox.height / 2) - (changeBox.y + changeBox.height / 2)) <= 1)

  const couponField = checkout.locator(".zsd-checkout-coupon")
  const couponSelect = couponField.getByRole("combobox", { name: "免邮券", exact: true })
  const couponLabel = couponField.locator("label")
  await couponSelect.waitFor()
  const [selectBox, labelBox] = await Promise.all([couponSelect.boundingBox(), couponLabel.boundingBox()])
  assert.ok(selectBox && labelBox)
  assert.ok(selectBox.width <= 320 && selectBox.x >= labelBox.x + labelBox.width)
  assert.ok(Math.abs(selectBox.y + selectBox.height / 2 - labelBox.y - labelBox.height / 2) <= 1)
  await noOverflow(page)
  await screenshot(page, "pc-checkout-review")

  const viewport = page.viewportSize()
  assert.ok(viewport)
  try {
    await page.setViewportSize({ ...viewport, width: 390 })
    const [field, select, label] = await Promise.all([
      couponField.boundingBox(), couponSelect.boundingBox(), couponLabel.boundingBox(),
    ])
    assert.ok(field && select && label)
    assert.ok(select.y >= label.y + label.height && select.x + select.width <= field.x + field.width + 1)
    await noOverflow(page)
    await screenshot(page, "phone-checkout-coupon")
  } finally {
    await page.setViewportSize(viewport)
  }

  await change.click()
  const picker = page.getByRole("dialog", { name: "更换收货地址" })
  await picker.waitFor()
  assert.equal(await picker.getByRole("button", { name: "取消", exact: true }).count(), 0)
  assert.ok(await picker.getByRole("button", { name: "新增地址", exact: true }).isVisible())
  await screenshot(page, "pc-checkout-address")
  await picker.getByRole("button", { name: "关闭更换收货地址", exact: true }).click()
  await picker.waitFor({ state: "hidden" })
  await change.click()
  await picker.getByRole("button", { name: "使用此地址", exact: true }).click()
  await picker.waitFor({ state: "hidden" })
}

async function verifyMemberRecovery(page, mock, childId) {
  const activateCart = async () => {
    await page.locator('[data-view="plugin:zhishudali"]').click()
    await page.getByRole("tab", { name: "我的", exact: true }).click()
    await page.locator(".zsd-cart-row").first().waitFor()
  }
  const remove = page.getByRole("button", { name: /从借书车删除/ })
  const lookup = page.getByRole("button", { name: "核对操作结果", exact: true })
  const storageKey = `zhishudali:member-operation:${childId}:2`
  const oldId = crypto.randomUUID()
  await page.evaluate(({ storageKey, oldId }) => sessionStorage.setItem(storageKey, JSON.stringify({
    id: oldId, path: "member/cart/remove", label: "移除图书",
  })), { storageKey, oldId })
  await activateCart()
  await page.waitForFunction((key) => sessionStorage.getItem(key) === null, storageKey)
  assert.ok(mock.seen.includes("member/operations/close-if-unstarted"))
  assert.equal(mock.removals(), 0)
  await page.getByRole("checkbox", { name: /全选/ }).first().check()
  for (const [response, message] of [
    [{ json: { ok: false, error: { code: "ACTION_UNAVAILABLE", message: "此删除接口已下线。" } } }, "此删除接口已下线。"],
    [{ json: { ok: false, error: { code: "VALIDATION_ERROR", message: "此删除请求参数无效。" } } }, "此删除请求参数无效。"],
    [{ status: 503, json: {
      kind: "plugin_updating", error: "应用服务暂不可用，请稍后重试。", dispatchState: "not_dispatched",
    } }, "应用服务暂不可用，请稍后重试。"],
  ]) {
    mock.setRemovalError(response)
    await remove.click()
    await page.getByText(message, { exact: true }).waitFor()
    assert.equal(await lookup.count(), 0)
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), storageKey), null)
    assert.ok(await page.getByRole("button", { name: "确认借书", exact: true }).isEnabled())
    assert.equal(mock.removals(), 0)
  }
  mock.setRemovalError(undefined)
  mock.dropRemovalResponse()
  await remove.click()
  await page.locator(".zsd-cart-row").first().waitFor({ state: "detached" })
  assert.equal(mock.removals(), 1)
  assert.ok(mock.seen.some((path) => path.startsWith("member/operations/") && path !== `member/operations/${oldId}`))
  assert.equal(await lookup.count(), 0)
  assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), storageKey), null)
}

async function verifySubmissionRecovery(page, mock, childId) {
  const activateCart = async () => {
    await page.locator('[data-view="plugin:zhishudali"]').click()
    await page.getByRole("tab", { name: "我的", exact: true }).click()
    await page.locator(".zsd-cart-row").first().waitFor()
  }
  mock.restoreCart()
  mock.dropSubmitResponse()
  await page.reload()
  await activateCart()
  await page.getByRole("checkbox", { name: /全选/ }).first().check()
  await page.getByRole("button", { name: "确认借书", exact: true }).click()
  await confirmCheckout(page)
  await page.getByText("借阅回执接口暂不可用。", { exact: true }).waitFor()
  const storageKey = `zhishudali:checkout-submissions:${childId}:2`
  assert.deepEqual(await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)), storageKey), [[quoteId, 1]])
  await page.reload()
  await activateCart()
  await page.waitForFunction((key) => sessionStorage.getItem(key) === null, storageKey)
  assert.equal(mock.seen.filter((item) => item === `checkout/status/${quoteId}`).length, 2)
  await page.getByRole("button", { name: "我的订单", exact: true }).click()
  await page.getByRole("button", { name: "重试清理借书车", exact: true }).first().click()
  await page.getByText("本次选中的图书已移出借书车。", { exact: true }).first().waitFor()
  await page.getByRole("button", { name: "借书车", exact: true }).click()
  await page.locator(".zsd-cart-row").first().waitFor({ state: "detached" })
  assert.equal(mock.submits(), 1)
}

async function confirmCheckout(page) {
  await page.getByRole("button", { name: "提交订单", exact: true }).click()
}

async function verifyUndeliveredQuote(page, mock, childId) {
  const id = crypto.randomUUID()
  const storageKey = `zhishudali:checkout-submissions:${childId}:2`
  const submittedBefore = mock.submits()
  await page.evaluate(({ storageKey, id }) =>
    sessionStorage.setItem(storageKey, JSON.stringify([[id, 2]])), { storageKey, id })
  let checks = 0
  await page.route(`**/checkout/status/${id}`, (route) => {
    checks += 1
    const waiting = checks === 1
    return route.fulfill({ json: { ok: true, data: {
      id, status: waiting ? "processing" : "rejected", cleanup: waiting ? "pending" : "done",
      count: waiting ? 2 : 0, amount: 0, message: waiting ? "尚未收到本次提交，正在核对。" : "本次借阅未提交。",
    } } })
  })
  await page.reload()
  await page.locator('[data-view="plugin:zhishudali"]').click()
  await page.getByRole("tab", { name: "我的", exact: true }).click()
  await page.getByRole("button", { name: "我的订单", exact: true }).click()
  await page.getByText("本次借阅未提交。", { exact: true }).waitFor()
  const terminal = page.locator("article").filter({ hasText: "本次借阅未提交。" })
  await terminal.getByText("2 册 · 0 元", { exact: true }).waitFor()
  assert.equal(await terminal.getByRole("button", { name: "查询提交状态" }).count(), 0)
  assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), storageKey), null)
  assert.equal(checks, 2)
  assert.equal(mock.submits(), submittedBefore)
}

async function openCartCheckout(page) {
  await page.getByRole("checkbox", { name: /全选/ }).first().check()
  await page.getByRole("button", { name: "确认借书", exact: true }).click()
  return page.locator(".zsd-checkout-page")
}

async function openRecoveryCheckout(page, mock) {
  mock.restoreCart()
  await page.reload()
  await page.locator('[data-view="plugin:zhishudali"]').click()
  await page.getByRole("tab", { name: "我的", exact: true }).click()
  return openCartCheckout(page)
}

async function verifyDelayedReceiptRedirect(page, mock) {
  const waiting = { id: quoteId, status: "processing", cleanup: "pending", count: 1, amount: 0, message: "正在核对本次确认。" }
  const original = { ...waiting, id: crypto.randomUUID(), status: "submitted", message: "已找回原借阅回执。" }
  const checked = { ...original, cleanup: "done", message: "原借阅回执已核对完成。" }
  const refused = "本次回执查询未派发。"
  const submissions = []
  const conflictLookups = []
  const observeRequest = (request) => {
    if (new URL(request.url()).pathname.endsWith("/member/operations/conflicts"))
      conflictLookups.push(request.postDataJSON())
  }
  let originalAvailable = false
  let originalReads = 0
  async function respond(route) {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith("/checkout/submit")) {
      submissions.push(route.request().postDataJSON().id)
      return route.fulfill({ json: {} })
    }
    if (path.endsWith("/checkout/status/" + quoteId))
      return route.fulfill({ json: ok(originalAvailable ? original : waiting) })
    if (path.endsWith("/checkout/status/" + original.id)) {
      originalReads++
      if (originalReads > 1)
        return route.fulfill({ status: 503, json: { kind: "plugin_updating", error: refused, dispatchState: "not_dispatched" } })
      return route.fulfill({ json: ok(checked) })
    }
    return route.fallback()
  }

  page.on("request", observeRequest)
  await page.route("**/checkout/**", respond)
  try {
    const checkout = await openRecoveryCheckout(page, mock)
    await confirmCheckout(page)
    await checkout.getByText(waiting.message, { exact: true }).waitFor()
    originalAvailable = true
    await checkout.getByText(original.message, { exact: true }).waitFor()
    await checkout.getByRole("button", { name: "查询提交状态", exact: true }).click()
    await checkout.getByText(checked.message, { exact: true }).waitFor()
    await checkout.getByRole("button", { name: "返回借书车" }).click()
    await openCartCheckout(page)
    await confirmCheckout(page)
    await checkout.getByText(refused, { exact: true }).waitFor()
    await checkout.getByText(checked.message, { exact: true }).waitFor()
    assert.deepEqual(submissions, [quoteId])
    assert.deepEqual(conflictLookups, [])
    assert.equal(originalReads, 2)
    checks.push("Open checkout follows a delayed receipt ID and queries the original order without resubmitting")
  } finally {
    page.off("request", observeRequest)
    await page.unroute("**/checkout/**", respond)
  }
}

async function verifyUnknownReceiptCount(page, mock, childId) {
  const key = `zhishudali:checkout-submissions:${childId}:2`
  const entries = [[crypto.randomUUID(), 3], [crypto.randomUUID(), 0]]
  const message = "旧确认的提交结果待核对。"
  const path = "**/checkout/status/*"
  const respond = (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop()
    if (!entries.some(([savedId]) => savedId === id)) return route.fallback()
    return route.fulfill({ json: ok({ id, status: "uncertain", cleanup: "pending", count: 0, amount: 0, message }) })
  }
  const submissions = mock.submits()
  await page.route(path, respond)
  try {
    await page.evaluate(({ key, entries }) => sessionStorage.setItem(key, JSON.stringify(entries)), { key, entries })
    for (let visit = 0; visit < 2; visit++) {
      await page.reload()
      await page.locator('[data-view="plugin:zhishudali"]').click()
      await page.getByRole("tab", { name: "我的", exact: true }).click()
      await page.getByRole("button", { name: "我的订单", exact: true }).click()
      const cards = page.locator("article").filter({ hasText: message })
      await cards.getByText("3 册 · 0 元", { exact: true }).waitFor()
      await cards.getByText("册数待核对 · 0 元", { exact: true }).waitFor()
      assert.equal(await cards.getByRole("button", { name: "查询提交状态", exact: true }).count(), 2)
      assert.deepEqual(await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)), key), entries)
    }
    assert.equal(mock.submits(), submissions)
    checks.push("An uncertain receipt with no server count retains its known book count after two reloads")
  } finally {
    await page.unroute(path, respond)
    await page.evaluate((key) => sessionStorage.removeItem(key), key)
  }
}

async function verifyCheckoutMemberBlock(page, mock, childId) {
  const storageKey = `zhishudali:checkout-submissions:${childId}:2`
  const blocked = "所选项目有会员操作待核对。"
  const unsent = "宿主未派发本次请求。"
  const path = /\/(?:checkout\/(?:submit|status\/[^/]+)|member\/operations\/conflicts)$/
  const conflictLookups = [], submissions = []
  let scenario, reads = 0
  const respond = (route) => {
    const request = route.request()
    const url = new URL(request.url()).pathname
    if (url.endsWith("/member/operations/conflicts")) {
      conflictLookups.push(request.postDataJSON())
      return route.fulfill({ json: ok({ items: [] }) })
    }
    if (url.endsWith("/checkout/submit")) {
      submissions.push(request.postDataJSON().id)
      if (scenario === "blocked")
        return route.fulfill({ json: { ok: false, error: { code: "MEMBER_TARGET_PENDING", message: blocked } } })
    } else reads++
    return route.fulfill({ status: 503, json: {
      kind: "MEMBER_TARGET_PENDING", error: unsent, dispatchState: "not_dispatched",
    } })
  }
  await page.route(path, respond)
  try {
    for (scenario of ["blocked", "unsent", "restored"]) {
      if (scenario === "restored")
        await page.evaluate(({ key, id }) => sessionStorage.setItem(key, JSON.stringify([[id, 1]])), { key: storageKey, id: quoteId })
      const checkout = await openRecoveryCheckout(page, mock)
      await confirmCheckout(page)
      await checkout.getByText(scenario === "blocked" ? blocked : unsent, { exact: true }).waitFor()
      if (scenario === "blocked")
        await checkout.getByRole("button", { name: "重新查找原操作" }).waitFor()
      const restored = scenario === "restored"
      await checkout.getByRole("heading", { name: restored ? "提交结果待核对" : "借阅订单未提交" }).waitFor()
      assert.deepEqual(await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)), storageKey), restored ? [[quoteId, 1]] : null)
      assert.equal(submissions.length, scenario === "blocked" ? 1 : 2)
      assert.deepEqual(conflictLookups, [{ cart: [selectBook], addresses: [{ id: address.id }] }])
    }
    assert.ok(reads > 0)
    checks.push("Only a plugin-confirmed member blocker looks up the checkout targets; restored quotes survive a refused status read")
  } finally {
    await page.unroute(path, respond)
    await page.evaluate((key) => sessionStorage.removeItem(key), storageKey)
  }
}

async function verifySavedAddressSelection(page, mock) {
  const path = /\/(?:checkout\/(?:context|prepare|submit)|member\/(?:addresses(?:\/save)?|operations\/[^/]+))$/
  const confirmedId = "13", otherId = "12"
  let scenario, rows, operationId
  const saves = [], prepares = [], statusReads = []
  const respond = (route) => {
    const request = route.request()
    const url = new URL(request.url()).pathname
    if (url.endsWith("/member/addresses/save")) {
      const body = request.postDataJSON()
      operationId = body.operationId
      saves.push(operationId)
      const saved = { ...body.input, id: confirmedId }
      const concurrent = { ...saved, id: otherId, town: "并发新增街道" }
      const atSave = [address, concurrent, saved]
      rows = scenario === "removed" ? [address, concurrent] : atSave
      if (scenario === "recovered") return route.fulfill({ json: {} })
      return route.fulfill({ json: ok({ items: atSave, ...(scenario === "legacy" ? {} : { savedAddressId: confirmedId }) }) })
    }
    if (url.endsWith("/member/operations/" + operationId)) {
      statusReads.push(operationId)
      const unrelated = statusReads.length === 1
      return route.fulfill({ json: ok({
        operationId: unrelated ? crypto.randomUUID() : operationId, path: "member/addresses/save",
        state: "succeeded", savedAddressId: unrelated ? otherId : confirmedId,
      }) })
    }
    if (url.endsWith("/member/addresses")) return route.fulfill({ json: ok({ items: rows }) })
    if (url.endsWith("/checkout/context")) return route.fulfill({ json: ok({ cart: [cartEntry], addresses: rows, coupons: [coupon] }) })
    if (url.endsWith("/checkout/prepare")) {
      const { addressId } = request.postDataJSON()
      prepares.push(addressId)
      return route.fulfill({ json: ok({ quote: {
        id: quoteId, expiresAt: new Date(Date.now() + 180000).toISOString(),
        address: rows.find((item) => item.id === addressId), count: 1, amount: 0,
        groups: [{ libraryCode: PUB, libraryName: "预借书库", items: [cartEntry], coupon, amount: 0 }],
      } }) })
    }
    if (url.endsWith("/checkout/submit")) {
      assert.equal(request.postDataJSON().id, quoteId)
      return route.fulfill({ json: ok({
        id: quoteId, status: "submitted", cleanup: "done", count: 1, amount: 0, message: "借阅订单已提交。",
      }) })
    }
    return route.fallback()
  }
  await page.route(path, respond)
  try {
    for (scenario of ["immediate", "recovered", "legacy", "removed", "list"]) {
      rows = [address]
      operationId = undefined
      const checkout = await openRecoveryCheckout(page, mock)
      if (scenario === "list") {
        await checkout.getByRole("button", { name: "返回借书车" }).click()
        await page.getByRole("button", { name: "收货地址", exact: true }).click()
        await page.getByRole("button", { name: "新增地址", exact: true }).click()
      } else {
        await checkout.getByRole("button", { name: "更改地址" }).click()
        await page.getByRole("dialog", { name: "更换收货地址" }).getByRole("button", { name: "新增地址" }).click()
      }
      const editor = page.getByRole("dialog", { name: "新增地址", exact: true })
      await editor.getByLabel("收件人姓名").fill("新收件人")
      await editor.getByLabel("手机号").fill(address.phone)
      await editor.getByLabel("城市", { exact: true }).selectOption(address.city)
      await editor.getByLabel("区／县", { exact: true }).selectOption(address.area)
      await editor.getByLabel("详细地址").fill("已核对的新地址")
      await editor.getByRole("button", { name: "保存地址" }).click()
      if (scenario === "recovered") {
        await editor.getByText(/回执与原操作不一致/).waitFor()
        assert.ok(await editor.getByRole("button", { name: "保存地址" }).isDisabled())
        await editor.getByRole("button", { name: "核对操作结果" }).click()
      }
      await editor.waitFor({ state: "hidden" })
      if (scenario === "list") {
        const list = page.locator(".zsd-addresses")
        await list.getByText("共 3 个", { exact: true }).waitFor()
        assert.equal(await list.locator("li").filter({ hasText: "新收件人" }).count(), 2)
        await list.getByText(/并发新增街道/).waitFor()
        continue
      }
      let expectedId = confirmedId
      if (scenario === "legacy" || scenario === "removed") {
        const choose = checkout.getByRole("button", { name: "选择收货地址" })
        await choose.waitFor()
        assert.ok(await checkout.getByRole("button", { name: "提交订单" }).isDisabled())
        await choose.click()
        const picker = page.getByRole("dialog", { name: "更换收货地址" })
        assert.equal(await picker.locator("input:checked").count(), 0)
        expectedId = scenario === "removed" ? otherId : confirmedId
        await picker.locator(`input[value="${expectedId}"]`).check()
        await picker.getByRole("button", { name: "使用此地址" }).click()
      }
      await checkout.getByText("新收件人", { exact: false }).waitFor()
      await confirmCheckout(page)
      await checkout.getByRole("heading", { name: "借阅提交回执" }).waitFor()
      assert.equal(prepares.at(-1), expectedId)
    }
    assert.equal(saves.length, 5)
    assert.deepEqual(statusReads, [saves[1], saves[1]])
    checks.push("Checkout uses the verified saved address ID, reconciles its own lost response, and requires manual selection for legacy or missing addresses")
  } finally {
    await page.unroute(path, respond)
  }
}

async function verifyIndependentMemberTargets(page, childId) {
  const storageKey = `zhishudali:member-operation:${childId}:2`
  const entries = [
    { id: crypto.randomUUID(), path: "member/cart/remove", targets: [selectBook] },
    { id: crypto.randomUUID(), path: "member/favorites/remove", targets: [{ recordId: "101" }] },
  ]
  let resolved = false
  for (const entry of entries) {
    await page.route(`**/member/operations/${entry.id}`, (route) => route.fulfill({ json: ok({
      operationId: entry.id, path: entry.path, state: resolved ? "succeeded" : "uncertain",
      pendingTargets: resolved ? [] : entry.targets,
    }) }))
  }
  const otherEntry = { ...cartEntry, book: records[1], rowRef: crypto.randomBytes(32).toString("base64url") }
  await page.route("**/member/cart", (route) => route.fulfill({ json: ok({
    items: [cartEntry, otherEntry],
  }) }))
  await page.evaluate(({ storageKey, entries }) => sessionStorage.setItem(storageKey, JSON.stringify(entries)),
    { storageKey, entries })
  await page.reload()
  await page.locator('[data-view="plugin:zhishudali"]').click()
  await page.getByRole("tab", { name: "我的", exact: true }).click()
  const check = page.getByRole("button", { name: "核对操作结果", exact: true })
  await check.nth(1).waitFor()
  const target = page.locator(".zsd-cart-row").filter({ hasText: book.title })
  const other = page.locator(".zsd-cart-row").filter({ hasText: records[1].title })
  assert.ok(await target.getByRole("button").isDisabled())
  assert.ok(await other.getByRole("button").isEnabled())
  await other.getByRole("checkbox").check()
  assert.ok(await page.getByRole("button", { name: "确认借书", exact: true }).isEnabled())
  resolved = true
  await check.first().click()
  await page.waitForFunction((key) => JSON.parse(sessionStorage.getItem(key)).length === 1, storageKey)
  await check.click()
  await page.waitForFunction((key) => sessionStorage.getItem(key) === null, storageKey)
  assert.ok(await target.getByRole("button").isEnabled())
}

run()
  .catch((error) => {
    process.exitCode = 1
    console.error(error)
    console.error(`Isolated service logs: ${scratch}`)
  })
  .finally(async () => {
    await Promise.allSettled(browsers.map((browser) => browser.close()))
    for (const child of children) child.kill()
    fs.writeFileSync(
      path.join(reportDir, "report.json"),
      JSON.stringify(
        {
          artifactSha256: crypto
            .createHash("sha256")
            .update(fs.readFileSync(packageFile))
            .digest("hex"),
          checks,
          failures,
          passed: !process.exitCode,
        },
        null,
        2,
      ),
    )
    for (const check of checks) console.log(`PASS ${check}`)
  })
