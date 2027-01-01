/** Standalone UI regression. All page assets and every library response are provided in memory. */
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium, expect } from "playwright/test"
import { build } from "vite"
import { pluginViteConfig } from "../../scripts/plugin_vite_config.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const origin = "http://member-fixture.test"
const storageKey = "zhishudali:member-operation:fixture-child:4"
const makeBook = (id) => ({ recordId: id, title: "样书" + id, libCode: "A", canLoanCount: 2 })
const cart = ["101", "102", "103"].map((id) => ({
  book: makeBook(id),
  rowRef: id.padStart(43, "a"),
  volume: "1:1",
  volumeLabel: "全册",
}))
const favorites = ["201", "202"].map(makeBook)
const address = {
  id: "11",
  name: "样例甲",
  phone: "13900000001",
  detail: "样例街一号",
  isDefault: true,
}
const alternate = { ...address, id: "12", name: "样例乙", isDefault: false }
const coupon = { id: "21", libraryCode: "A", title: "测试免邮券", remaining: 1 }
const loans = [
  { barcode: "FS1001", title: "测试绘本", dueDate: "2030-01-18", renewCount: 0, status: "on_loan" },
  { barcode: "FS1002", title: "测试故事集", dueDate: "2030-01-19", renewCount: 1, status: "renewed" },
  { barcode: "FS1003", title: "测试自然图鉴", dueDate: "2029-12-20", renewCount: 0, status: "overdue", volume: "3:2" },
].map((loan) => ({ author: "测试作者", volume: "1:1", cover: "", loanDate: "2029-12-15", ...loan }))
const renewalWrites = []
const returnWrites = []
const returnLibraries = [
  { code: "FS001FG053", name: "样例智能立库", contactName: "值班员甲", contactPhone: "075700000001", address: "样例馆一号" },
  { code: "FS001FG001", name: "样例预借书库", contactName: "值班员乙", contactPhone: "075700000002", address: "样例馆二号" },
]
const pickupDays = ["2030-01-03", "2030-01-04"].map((date) => ({
  date,
  slots: [["09", "10"], ["10", "11"]].map(([start, end]) => ({
    startTime: `${date} ${start}:00:00`, endTime: `${date} ${end}:00:00`,
  })),
}))
const returnCoupon = { ...coupon, libraryCode: returnLibraries[0].code, title: "样例还书免邮券", status: "usable" }
const loanKey = ({ barcode, loanDate, dueDate, renewCount }) => ({ barcode, loanDate, dueDate, renewCount })
const deliveryRevision = "b".repeat(64)
let finishRenewal
const cartTarget = (id) => ({ recordId: id, libraryCode: "A", volume: "1:1" })
const memberState = () => ({
  cart: cart.map((row) => cartTarget(row.book.recordId)),
  favorites: favorites.map((book) => book.recordId),
})
const ok = (data) => ({ ok: true, data })
const fail = (code, message) => ({ ok: false, error: { code, message } })
const results = new Map()
const writes = []
const checks = []
const sealed = []
const lookups = []
const submissions = []
const unexpected = []
let pauseCheck, resumeCheck
let loanLookup
let discoverable = [],
  failLookup = false

function libraryApi(path, { body = {} } = {}) {
  const route = path.replace(/^binding\/4\//, "")
  switch (route) {
    case "reading/list":
      return ok({ items: [], next: null, revision: 0 })
    case "auth/status":
      return ok({ status: "connected", configured: true, bindingRevision: 4 })
    case "catalog/categories":
      return ok({ items: [] })
    case "catalog/find":
      return ok({
        items: ["102", "201"].map(makeBook),
        pagination: { total: 2, pages: 1, page: 1, pageSize: 20, hasNextPage: false },
      })
    case "catalog/detail":
      return ok({
        book: makeBook(body.recordId),
        warnings: [],
        holdings: [
          {
            libraryCode: "A",
            name: "测试书库",
            available: 2,
            volumes: [
              { value: "1:1", label: "全册" },
              { value: "2:2", label: "第二卷" },
            ],
          },
        ],
      })
    case "member/state":
      return ok(memberState())
    case "catalog/libraries":
      return ok({ items: [{ code: "A", name: "测试书库" }] })
    case "member/cart":
      return ok({ items: cart })
    case "member/loans":
      return ok({ items: loans, maxRenewBatch: 40, maxReturnBatch: 20 })
    case "member/loans/renew":
      renewalWrites.push(body.items)
      if (loanLookup) return fail("MEMBER_TARGET_PENDING", "此借阅有待核对的原操作。")
      return new Promise((resolve) => {
        finishRenewal = () => {
          Object.assign(loans[0], { dueDate: "2030-02-18", renewCount: 1, status: "renewed" })
          resolve(ok({
            items: [
              { barcode: loans[0].barcode, state: "succeeded" },
              { barcode: loans[1].barcode, state: "failed", message: "超过最大可续借次数，不能续借。" },
            ],
            pendingTargets: [],
          }))
        }
      })
    case "member/favorites":
      return ok({ items: favorites })
    case "member/addresses":
      return ok({ items: [address, alternate] })
    case "returns/context":
      return ok({
        items: body.items.map(({ barcode }) => ({ ...loans.find((loan) => loan.barcode === barcode), publisher: "样例出版社" })),
        addresses: [address, alternate],
        libraries: returnLibraries,
      })
    case "returns/options":
      return ok({
        address: [address, alternate].find(({ id }) => id === body.addressId),
        library: returnLibraries.find(({ code }) => code === body.libraryCode),
        days: pickupDays,
        coupons: body.libraryCode === returnCoupon.libraryCode ? [returnCoupon] : [],
        deliveryRevision,
      })
    case "member/loans/return":
      returnWrites.push(body)
      return ok({ ok: true })
    case "orders/history":
      assert.equal(body.type, "2")
      return ok({
        items: [{ id: "77", number: "TEST-RETURN", type: "2", status: "8", libraryName: returnLibraries[0].name,
          createdAt: "2030-01-02 09:20:00", amount: 0, books: [] }],
        pagination: { page: 1, pageSize: 10, total: 1, pages: 1, hasNextPage: false },
      })
    case "checkout/context":
      return ok({ cart, addresses: [address, alternate], coupons: [coupon] })
    case "checkout/receipts":
      return ok({ items: [] })
    case "checkout/prepare": {
      assert.deepEqual(body.items, [cartTarget("102")])
      assert.equal(body.addressId, "12")
      return ok({
        quote: {
          id: randomUUID(),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          amount: 0,
          count: 1,
          address: alternate,
          groups: [{ libraryCode: "A", libraryName: "测试书库", items: [cart[1]], coupon }],
        },
      })
    }
    case "checkout/submit":
      submissions.push(body.id)
      return fail("MEMBER_TARGET_PENDING", "此册有会员操作待核对。")
    case "member/operations/conflicts":
      lookups.push(body)
      if (loanLookup && body.loans) return loanLookup(body)
      if (failLookup) return fail("SERVICE_UNAVAILABLE", "原回执列表暂不可用。")
      return ok({ items: discoverable })
    case "member/cart/remove":
    case "member/favorites/remove":
    case "member/addresses/remove": {
      writes.push([route, body])
      const { operationId, rowRef, ...target } = body
      if (route === "member/cart/remove") {
        const row = cart.find((item) => item.book.recordId === body.recordId)
        assert.deepEqual(target, cartTarget(body.recordId))
        assert.equal(typeof rowRef, "string")
        if (rowRef !== row.rowRef) return fail("CART_ROW_CHANGED", "请刷新后再删除这条记录。")
        if (body.recordId === "103") {
          row.rowRef = randomBytes(32).toString("base64url")
          return ok({ ok: true, state: memberState() })
        }
      }
      if (body.recordId === "202")
        return fail("MEMBER_TARGET_PENDING", "馆方项目有另一笔待核对操作。")
      results.set(operationId, {
        operationId,
        path: route,
        state: "uncertain",
        pendingTargets: [target],
      })
      return fail("ACTION_UNCONFIRMED", "请核对本次操作。")
    }
    case "member/operations/close-if-unstarted": {
      sealed.push(body)
      return ok({ operationId: body.operationId, path: body.path, state: "cancelled" })
    }
  }
  if (route.startsWith("member/operations/")) {
    const id = route.split("/").pop()
    checks.push(id)
    if (id === pauseCheck)
      return new Promise((done) => {
        resumeCheck = () => done(ok(results.get(id)))
      })
    return results.has(id) ? ok(results.get(id)) : fail("OPERATION_NOT_FOUND", "无记录。")
  }
  unexpected.push(path)
  throw Error("Unexpected fixture API " + path)
}

const compiled = await build({
  ...pluginViteConfig(root, "zhishudali"),
  logLevel: "error",
  define: { "process.env.NODE_ENV": '"production"' },
  build: {
    write: false,
    lib: {
      entry: resolve(root, "plugins/zhishudali/frontend/entry.ts"),
      formats: ["es"],
      fileName: () => "member.js",
    },
  },
})
const files = new Map(
  compiled[0].output.map((file) => [
    "/" + file.fileName,
    file.type === "chunk"
      ? { body: file.code, contentType: "application/javascript" }
      : { body: file.source, contentType: "text/css" },
  ]),
)
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>知书达里会员回归</title>
${[...files.keys()]
  .filter((key) => key.endsWith(".css"))
  .map((key) => '<link rel="stylesheet" href="' + key + '">')
  .join("")}
<style>${readFileSync(resolve(root, "frontend/shared/src/workspace-theme.css"), "utf8")}
*,*::before,*::after{box-sizing:border-box}html,body,#app,#app>.zhishudali-ui{height:100%;margin:0}body{font-family:system-ui,sans-serif}</style></head><body><main id="app"></main><div id="overlay"></div>
<script type="module">import {mount} from "/member.js"; window.notices=[]; mount(document.querySelector("#app"), {
 child:{id:"fixture-child",name:"样例"}, releaseId:"fixture", signal:new AbortController().signal,
 isActive:()=>true, onVisibility:()=>()=>{}, overlay:document.querySelector("#overlay"), api:window.libraryApi, notify:(text)=>window.notices.push(text)
});</script></body></html>`
const browser = await chromium.launch()
try {
  const context = await browser.newContext({
    viewport: { width: 1150, height: 850 },
    reducedMotion: "reduce",
  })
  const page = await context.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  await context.exposeFunction("libraryApi", libraryApi)
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    assert.equal(url.origin, origin)
    const file = files.get(url.pathname)
    if (file) return route.fulfill(file)
    assert.equal(url.pathname, "/")
    return route.fulfill({ body: html, contentType: "text/html" })
  })
  const button = (name) => page.getByRole("button", { name, exact: true })
  const openMy = async () => {
    await page.getByRole("tab", { name: "我的", exact: true }).click()
    await page.locator(".zsd-cart-row").first().waitFor()
  }
  const section = (name) =>
    page
      .getByRole("navigation", { name: "个人图书馆" })
      .getByRole("button", { name, exact: true })
      .click()
  const cartRemove = (id) => button("从借书车删除《样书" + id + "》全册")
  const favoriteRemove = (id) => button("取消收藏《样书" + id + "》")
  const notice = (text) =>
    page.locator(".zsd-personal-notice:visible .zsd-spread").filter({ hasText: text })
  const stored = () =>
    page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "[]"), storageKey)
  const waitEntries = (n) =>
    page.waitForFunction(
      ([key, n]) => JSON.parse(sessionStorage.getItem(key) ?? "[]").length === n,
      [storageKey, n],
    )
  await page.goto(origin)
  assert.equal(await page.title(), "知书达里会员回归")
  await openMy()
  assert.deepEqual(lookups, [])
  await cartRemove("101").click()
  await notice("书目 101").getByText("核对操作结果").waitFor()
  assert.ok(await cartRemove("101").isDisabled())
  assert.ok(await cartRemove("102").isEnabled())
  const original103 = cart[2].rowRef
  await page.getByRole("checkbox", { name: /样书103/ }).check()
  await cartRemove("103").click()
  await page.waitForFunction(() =>
    window.notices.some((message) => message.includes("这一册已重新加入")),
  )
  await page.getByRole("checkbox", { name: /样书103/, checked: false }).waitFor()
  assert.equal(writes.at(-1)[1].rowRef, original103)
  assert.notEqual(cart[2].rowRef, original103)

  // A slow status read must not hold the POST lock or overwrite another pending operation.
  pauseCheck = writes[0][1].operationId
  await notice("书目 101").getByRole("button").click()
  await notice("书目 101").getByText("正在核对…").waitFor()
  await section("收藏")
  await favoriteRemove("201").click()
  await notice("书目 201").getByText("核对操作结果").waitFor()
  assert.ok(await favoriteRemove("201").isDisabled())
  await favoriteRemove("202").click()
  await page.getByText("馆方项目有另一笔待核对操作。", { exact: true }).waitFor()
  await page.getByText("当前儿童和读者证下没有可核对的原操作。", { exact: true }).waitFor()
  assert.equal((await stored()).length, 2)
  assert.ok(!checks.includes(writes.at(-1)[1].operationId))
  pauseCheck = undefined
  resumeCheck()
  await section("收货地址")
  await page
    .locator(".zsd-address-row")
    .first()
    .getByRole("button", { name: "删除", exact: true })
    .click()
  const dialog = page.getByRole("dialog", { name: "删除收货地址" })
  await dialog.getByRole("button", { name: "确认删除" }).click()
  await waitEntries(3)
  await dialog.getByRole("button", { name: "取消", exact: true }).click()
  const remembered = await stored()
  assert.ok(!JSON.stringify(remembered).includes(address.phone))
  assert.ok(!JSON.stringify(remembered).includes("rowRef"))
  const writeCount = writes.length

  await page.reload()
  await openMy()
  await page.waitForFunction(
    () => document.querySelectorAll(".zsd-personal-notice button:enabled").length === 3,
  )
  assert.ok(await cartRemove("101").isDisabled())
  assert.ok(await cartRemove("102").isEnabled())
  await page.getByRole("checkbox", { name: /样书102/ }).check()
  await button("确认借书").click()
  await button("更改地址").waitFor()
  const changeButtonSize = (button) => button.evaluate((element) => {
    const { height, paddingInlineStart, paddingInlineEnd } = getComputedStyle(element)
    return { height, paddingInlineStart, paddingInlineEnd }
  })
  const checkoutChangeSize = await changeButtonSize(button("更改地址"))
  assert.ok(await button("提交订单").isDisabled())
  await button("更改地址").click()
  const picker = page.getByRole("dialog", { name: "更换收货地址" })
  assert.ok(await picker.locator('input[value="11"]').isDisabled())
  await picker.locator('input[value="12"]').check()
  await picker.getByRole("button", { name: "使用此地址" }).click()
  await button("提交订单").click()
  await page.getByRole("heading", { name: "借阅提交回执", exact: true }).waitFor()
  await page.getByText("此册有会员操作待核对。", { exact: true }).waitFor()
  assert.equal(writes.length, writeCount)
  assert.equal(submissions.length, 1)
  await expect.poll(() => lookups.at(-1)).toEqual({ cart: [cartTarget("102")], addresses: [{ id: "12" }] })

  await section("收藏")
  const fav = remembered.find((row) => row.path === "member/favorites/remove")
  results.set(fav.id, { operationId: fav.id, state: "succeeded" })
  await notice("书目 201").getByRole("button").click()
  await waitEntries(2)
  await page.waitForFunction(
    () => !document.querySelector('[aria-label="取消收藏《样书201》"]').disabled,
  )
  assert.deepEqual(
    (await stored()).map((row) => row.id),
    remembered.filter((row) => row.id !== fav.id).map((row) => row.id),
  )

  // Old single-object journals lack targets. Only their family is ambiguous until the original receipt supplies one.
  const legacy = { id: randomUUID(), path: "member/favorites/remove", label: "取消收藏" }
  results.set(legacy.id, { state: "uncertain" })
  await page.evaluate(
    ([key, entry]) => sessionStorage.setItem(key, JSON.stringify(entry)),
    [storageKey, legacy],
  )
  await page.reload()
  await openMy()
  assert.ok(await cartRemove("101").isEnabled())
  await section("收藏")
  await favoriteRemove("201").waitFor()
  assert.ok(await favoriteRemove("201").isDisabled())
  assert.ok(await favoriteRemove("202").isDisabled())
  results.set(legacy.id, { state: "uncertain", pendingTargets: [{ recordId: "201" }] })
  await notice("取消收藏").getByRole("button").click()
  await notice("书目 201").waitFor()
  assert.ok(await favoriteRemove("202").isEnabled())
  await page.getByRole("tab", { name: "找书", exact: true }).click()
  await button("查看《样书201》馆藏").click()
  const detail = page.getByRole("dialog", { name: "图书详情" })
  await detail.getByRole("button", { name: "取消收藏" }).waitFor()
  assert.ok(await detail.getByRole("button", { name: "取消收藏" }).isDisabled())
  assert.ok(await detail.getByRole("button", { name: "加入借书车" }).isEnabled())
  await detail.getByRole("button", { name: "关闭图书详情" }).click()
  await page.getByRole("tab", { name: "我的", exact: true }).click()
  results.delete(legacy.id)
  await notice("书目 201").getByRole("button").click()
  await waitEntries(0)
  assert.deepEqual(sealed, [{ operationId: legacy.id, path: legacy.path }])

  // On refresh only the unresolved volume of a partial batch remains fenced.
  const batch = {
    id: randomUUID(),
    path: "member/cart/add",
    targets: [cartTarget("101"), cartTarget("102")],
  }
  results.set(batch.id, {
    state: "partially_succeeded",
    uncertain: true,
    pendingTargets: [cartTarget("102")],
  })
  await page.evaluate(
    ([key, entry]) => sessionStorage.setItem(key, JSON.stringify([entry])),
    [storageKey, batch],
  )
  await page.reload()
  await openMy()
  await notice("书目 102").getByText("核对操作结果").waitFor()
  assert.ok(await cartRemove("101").isEnabled())
  assert.ok(await cartRemove("102").isDisabled())
  assert.deepEqual((await stored())[0].targets, [cartTarget("102")])
  if (process.env.MEMBER_QA_SCREENSHOT)
    await page.screenshot({ path: process.env.MEMBER_QA_SCREENSHOT })
  const [secondBook] = cart.splice(1, 1)
  await page.getByRole("tab", { name: "找书", exact: true }).click()
  await button("查看《样书102》馆藏").click()
  await detail.getByRole("button", { name: "加入借书车" }).click()
  const volumes = page.getByRole("dialog", { name: "选择书库与册次" })
  assert.ok(await volumes.getByRole("checkbox", { name: "测试书库 全册" }).isDisabled())
  await volumes.getByRole("checkbox", { name: "测试书库 第二卷" }).check()
  assert.ok(await volumes.getByRole("button", { name: "确认加入借书车" }).isEnabled())
  assert.equal(writes.length, writeCount)

  // No sessionStorage handoff. Only a rejected target triggers discovery in this new tab.
  cart.splice(1, 0, secondBook)
  const fresh = await context.newPage()
  fresh.on("pageerror", (error) => errors.push(error.message))
  fresh.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  const freshButton = (name) => fresh.getByRole("button", { name, exact: true })
  const freshRead = () =>
    fresh.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "[]"), storageKey)
  await fresh.goto(origin)
  await fresh.getByRole("tab", { name: "我的", exact: true }).click()
  await freshButton("收藏").click()
  assert.deepEqual(await freshRead(), [])
  assert.equal(lookups.length, 2)
  const oldFavorite = {
    operationId: randomUUID(),
    path: "member/favorites/remove",
    state: "uncertain",
    pendingTargets: [{ recordId: "202" }],
  }
  discoverable = [oldFavorite]
  failLookup = true
  await freshButton("取消收藏《样书202》").click()
  await fresh.getByText("原回执列表暂不可用。", { exact: true }).waitFor()
  assert.deepEqual(await freshRead(), [])
  assert.ok(await freshButton("取消收藏《样书201》").isEnabled())
  failLookup = false
  await freshButton("重新查找原操作").click()
  await freshButton("核对操作结果").waitFor()
  assert.deepEqual(lookups.slice(-2), Array(2).fill({ favorites: [{ recordId: "202" }] }))
  assert.deepEqual(
    (await freshRead()).map((entry) => entry.id),
    [oldFavorite.operationId],
  )
  results.set(oldFavorite.operationId, { ...oldFavorite, state: "succeeded" })
  await freshButton("核对操作结果").click()
  await fresh.waitForFunction((key) => sessionStorage.getItem(key) === null, storageKey)
  assert.equal(checks.at(-1), oldFavorite.operationId)
  assert.equal(writes.length, writeCount + 1)

  await freshButton("借书车").click()
  await fresh.getByRole("checkbox", { name: /样书102/ }).check()
  await freshButton("确认借书").click()
  await freshButton("更改地址").click()
  await fresh.getByRole("dialog", { name: "更换收货地址" }).locator('input[value="12"]').check()
  await freshButton("使用此地址").click()
  const oldCart = {
    operationId: randomUUID(),
    path: "member/cart/add",
    state: "partially_succeeded",
    uncertain: true,
    pendingTargets: [cartTarget("102")],
  }
  discoverable = [oldCart]
  results.set(oldCart.operationId, {
    ...oldCart,
    added: [cartTarget("101")],
    alreadyPresent: [],
    notSubmitted: [cartTarget("103")],
    conflicts: [],
    failed: { action: cartTarget("102"), uncertain: true },
  })
  await freshButton("提交订单").click()
  await fresh.getByRole("heading", { name: "借阅提交回执", exact: true }).waitFor()
  await freshButton("核对操作结果").waitFor()
  assert.deepEqual(lookups.at(-1), { cart: [cartTarget("102")], addresses: [{ id: "12" }] })
  assert.deepEqual(
    await freshRead(),
    [{ id: oldCart.operationId, path: oldCart.path, targets: [cartTarget("102")] }],
  )
  const lookupCount = lookups.length
  await fresh.reload()
  await fresh.getByRole("tab", { name: "我的", exact: true }).click()
  await freshButton("核对操作结果").waitFor()
  await freshButton("从借书车删除《样书101》全册").waitFor()
  assert.ok(await freshButton("从借书车删除《样书101》全册").isEnabled())
  assert.ok(await freshButton("从借书车删除《样书102》全册").isDisabled())
  assert.ok(await freshButton("从借书车删除《样书103》全册").isEnabled())
  assert.equal(checks.at(-1), oldCart.operationId)
  assert.equal(lookups.length, lookupCount)
  assert.equal(submissions.length, 2)

  // Keep both selections mounted while the original removal is reconciled.
  const stale = await context.newPage()
  stale.on("pageerror", (error) => errors.push(error.message))
  stale.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  const staleButton = (name) => stale.getByRole("button", { name, exact: true })
  const checkRow = (id, checked) =>
    stale.getByRole("checkbox", { name: new RegExp("样书" + id), checked })
  await stale.goto(origin)
  await stale.getByRole("tab", { name: "我的", exact: true }).click()
  await checkRow("101").check()
  await checkRow("102").check()
  const before = writes.length
  const original101 = cart[0].rowRef
  await staleButton("从借书车删除《样书101》全册").click()
  const checkOriginal = staleButton("核对操作结果")
  await checkOriginal.waitFor()
  const remove101 = writes.at(-1)[1]
  assert.equal(remove101.rowRef, original101)
  assert.deepEqual(await stale.evaluate((key) => JSON.parse(sessionStorage.getItem(key)), storageKey), [
    { id: remove101.operationId, path: "member/cart/remove", targets: [cartTarget("101")] },
  ])
  await checkRow("101", true).waitFor()
  cart[0].rowRef = randomBytes(32).toString("base64url")
  results.set(remove101.operationId, { operationId: remove101.operationId, state: "succeeded" })
  await checkOriginal.click()
  await checkRow("101", false).waitFor()
  await checkRow("102", true).waitFor()
  assert.ok(await staleButton("确认借书").isEnabled())
  assert.equal(writes.length, before + 1)

  // A second tab replaces 103; the stale tab can only send the original rowRef.
  await checkRow("103").check()
  const previous = cart[2].rowRef
  await freshButton("从借书车删除《样书103》全册").click()
  await fresh.waitForFunction(() => window.notices.some((text) => text.includes("这一册已重新加入")))
  const replacement = cart[2].rowRef
  assert.notEqual(replacement, previous)
  await staleButton("从借书车删除《样书103》全册").click()
  await stale.getByText("请刷新后再删除这条记录。", { exact: true }).waitFor()
  await checkRow("103", false).waitFor()
  await checkRow("102", true).waitFor()
  assert.equal(writes.at(-1)[1].rowRef, previous)
  assert.equal(cart[2].rowRef, replacement)
  assert.equal(writes.length, before + 3)
  assert.equal(await stale.evaluate((key) => sessionStorage.getItem(key), storageKey), null)

  await staleButton("当前借阅").click()
  const loanList = stale.locator(".zsd-loans:visible")
  await loanList.getByText("已逾期", { exact: true }).waitFor()
  assert.equal(await loanList.getByRole("listitem").count(), 3)
  assert.deepEqual(await loanList.getByRole("heading", { level: 3 }).allTextContents(), [
    "测试绘本", "测试故事集", "测试自然图鉴 · 第2册",
  ])
  assert.ok(await staleButton("续借").isDisabled())
  await loanList.getByRole("checkbox", { name: "全选" }).check()
  await loanList.getByText("已选 3 册", { exact: true }).waitFor()
  await loanList.getByRole("checkbox", { name: /测试自然图鉴/ }).uncheck()
  await loanList.getByText("已选 2 册", { exact: true }).waitFor()
  await staleButton("续借").click()
  await staleButton("续借中…").waitFor()
  assert.ok(await staleButton("续借中…").isDisabled())
  assert.ok(await loanList.getByRole("checkbox", { name: "全选" }).isDisabled())
  assert.deepEqual(renewalWrites, [[
    { barcode: "FS1001", loanDate: "2029-12-15", dueDate: "2030-01-18", renewCount: 0 },
    { barcode: "FS1002", loanDate: "2029-12-15", dueDate: "2030-01-19", renewCount: 1 },
  ]])
  finishRenewal()
  const renewalSummary = "续借成功 1 册，续借失败 1 册。"
  await stale.waitForFunction((message) => window.notices.includes(message), renewalSummary)
  assert.equal(await loanList.getByText(renewalSummary, { exact: true }).count(), 0)
  await loanList.getByText("超过最大可续借次数，不能续借。", { exact: true }).waitFor()
  await loanList.getByText("2030-02-18", { exact: true }).waitFor()
  await loanList.getByText("已选 0 册", { exact: true }).waitFor()
  assert.equal(await stale.evaluate((key) => sessionStorage.getItem(key), storageKey), null)
  const statusesCentered = () => loanList.locator(".zsd-loan-row").evaluateAll((rows) =>
    rows.every((row) => {
      const bounds = row.getBoundingClientRect()
      const badge = row.querySelector(".zsd-loan-status").getBoundingClientRect()
      return Math.abs(bounds.y + bounds.height / 2 - (badge.y + badge.height / 2)) <= 1
    }),
  )
  assert.ok(await statusesCentered(), "Loan statuses should be vertically centered on desktop")
  if (process.env.LOANS_QA_SCREENSHOT) await stale.screenshot({ path: process.env.LOANS_QA_SCREENSHOT })
  await stale.setViewportSize({ width: 390, height: 844 })
  assert.ok(await statusesCentered(), "Loan statuses should be vertically centered on a narrow screen")
  const footer = await loanList.locator(".zsd-loan-footer").boundingBox()
  assert.ok(footer && footer.width <= 390 && footer.y + footer.height <= 844)
  if (process.env.LOANS_QA_MOBILE_SCREENSHOT) await stale.screenshot({ path: process.env.LOANS_QA_MOBILE_SCREENSHOT })

  const returnEntry = staleButton("预约还书")
  assert.ok(await returnEntry.isDisabled())
  await loanList.getByRole("checkbox", { name: /测试绘本/ }).check()
  await loanList.getByRole("checkbox", { name: /测试故事集/ }).check()
  await returnEntry.click()
  const review = stale.getByRole("region", { name: "确认还书" })
  const returnBooks = review.getByRole("region", { name: "待还图书" })
  await returnBooks.getByRole("heading", { name: "测试绘本" }).waitFor()
  async function verifyChangeButtonSizes() {
    for (const name of ["更改寄件地址", "更改收件书库"]) {
      const size = await changeButtonSize(review.getByRole("button", { name, exact: true }))
      assert.deepEqual(size, checkoutChangeSize, name)
    }
  }
  await verifyChangeButtonSizes()
  assert.equal(await returnBooks.getByRole("listitem").count(), 2)
  assert.ok(await review.getByRole("button", { name: "提交预约" }).isDisabled())
  assert.equal(returnWrites.length, 0)

  await review.getByRole("button", { name: "返回当前借阅" }).click()
  await loanList.getByText("已选 2 册", { exact: true }).waitFor()
  await returnEntry.click()
  const chooseDelivery = async (field, value) => {
    const label = `更改${field}`
    await review.getByRole("button", { name: label }).click()
    const picker = stale.getByRole("dialog", { name: label })
    if (field === "收件书库") {
      const { name } = returnLibraries.find((library) => library.code === value)
      await picker.getByRole("radio", { name, exact: true }).check()
    } else {
      await picker.getByRole("combobox", { name: field }).selectOption(value)
    }
    await picker.getByRole("button", { name: "确定", exact: true }).click()
  }
  await chooseDelivery("寄件地址", alternate.id)
  await review.getByText(alternate.name, { exact: true }).waitFor()
  const libraryTrigger = review.getByRole("button", { name: "更改收件书库", exact: true })
  const libraryPicker = stale.getByRole("dialog", { name: "更改收件书库" })
  const firstLibrary = libraryPicker.getByRole("radio", { name: returnLibraries[0].name, exact: true })
  const secondLibrary = libraryPicker.getByRole("radio", { name: returnLibraries[1].name, exact: true })
  const closeLibraryPicker = async () => {
    await libraryPicker.getByRole("button", { name: "关闭更改收件书库", exact: true }).click()
    await libraryPicker.waitFor({ state: "hidden" })
  }
  await libraryTrigger.click()
  await firstLibrary.waitFor()
  assert.equal(await libraryPicker.getByRole("radio").count(), returnLibraries.length)
  assert.ok(await firstLibrary.isChecked())
  await firstLibrary.press("ArrowDown")
  assert.ok(await secondLibrary.isChecked())
  assert.ok(!(await firstLibrary.isChecked()))
  await closeLibraryPicker()
  await review.getByRole("region", { name: "收件书库" }).getByText(returnLibraries[0].name, { exact: true }).waitFor()
  await chooseDelivery("收件书库", returnLibraries[1].code)
  await review.getByText(/付费预约请前往佛山图书馆官方小程序/).waitFor()
  const chooseSlot = async (day, index) => {
    const slot = day.slots[index]
    await review.getByRole("combobox", { name: "上门日期" }).selectOption(day.date)
    await review.getByRole("combobox", { name: "上门时段" }).selectOption(`${slot.startTime}/${slot.endTime}`)
    return slot
  }
  await chooseSlot(pickupDays[0], 0)
  assert.ok(await review.getByRole("button", { name: "提交预约" }).isDisabled())
  assert.equal(await review.getByText("¥0.00", { exact: true }).count(), 0)
  assert.equal(returnWrites.length, 0)

  await chooseDelivery("收件书库", returnLibraries[0].code)
  await review.getByText(/样例还书免邮券/).waitFor()
  const submitReturn = review.getByRole("button", { name: "提交预约" })
  assert.ok(await submitReturn.isDisabled(), "Changing the library clears the old pickup selection")
  const slot = await chooseSlot(pickupDays[1], 1)
  assert.ok(await submitReturn.isEnabled())
  await review.evaluate((element) => { element.querySelector(".zsd-return-body").scrollTop = 0 })
  const mobileReview = await review.boundingBox()
  const mobileSubmit = await submitReturn.boundingBox()
  const firstReturnBook = await returnBooks.getByRole("heading", { name: "测试绘本" }).boundingBox()
  assert.ok(mobileReview && mobileReview.width <= 390 && mobileSubmit && mobileSubmit.y + mobileSubmit.height <= 844)
  assert.ok(firstReturnBook && firstReturnBook.y < mobileSubmit.y, "The first selected book starts within the narrow viewport")
  const scroller = review.locator(".zsd-return-body")
  assert.ok(await scroller.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
  if (process.env.RETURN_QA_MOBILE_SCREENSHOT) await stale.screenshot({ path: process.env.RETURN_QA_MOBILE_SCREENSHOT })
  await stale.setViewportSize({ width: 1309, height: 891 })
  await verifyChangeButtonSizes()
  if (process.env.RETURN_QA_DESKTOP_SCREENSHOT) await stale.screenshot({ path: process.env.RETURN_QA_DESKTOP_SCREENSHOT })
  await libraryTrigger.click()
  await firstLibrary.waitFor()
  assert.ok(await firstLibrary.isChecked())
  if (process.env.RETURN_QA_LIBRARY_SCREENSHOT) {
    await libraryPicker.evaluate(async (dialog) => {
      await Promise.allSettled(dialog.getAnimations().map((animation) => animation.finished))
    })
    await stale.screenshot({ path: process.env.RETURN_QA_LIBRARY_SCREENSHOT })
  }
  await closeLibraryPicker()
  await submitReturn.click()
  await stale.getByRole("radio", { name: "还回单", checked: true }).waitFor()
  await stale.getByText("待取件", { exact: true }).waitFor()
  await stale.waitForFunction(() => window.notices.includes("预约还书成功。"))
  assert.equal(returnWrites.length, 1)
  const { operationId, ...submittedReturn } = returnWrites[0]
  assert.match(operationId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(submittedReturn, {
    items: loans.slice(0, 2).map(loanKey), addressId: alternate.id, libraryCode: returnLibraries[0].code,
    couponId: returnCoupon.id, pickupStartTime: slot.startTime, pickupEndTime: slot.endTime, deliveryRevision,
  })
  assert.equal(await stale.locator("vite-error-overlay, nextjs-portal").count(), 0)

  // An older tab stored only the barcode. Recover the original loan date from its receipt.
  const oldReturnId = "aac462dc-2d0a-47a6-8a2c-225efbe0e667"
  const returnPath = "member/loans/return"
  const oldLoan = { barcode: loans[0].barcode, loanDate: loans[0].loanDate }
  results.set(oldReturnId, { operationId: oldReturnId, path: returnPath, state: "uncertain", pendingTargets: [oldLoan] })
  await stale.evaluate(([key, entry]) => sessionStorage.setItem(key, JSON.stringify([entry])),
    [storageKey, { id: oldReturnId, path: returnPath, targets: [{ barcode: oldLoan.barcode }] }])
  await stale.reload()
  await stale.getByRole("tab", { name: "我的", exact: true }).click()
  await staleButton("当前借阅").click()
  const originalCopy = loanList.getByRole("checkbox", { name: /测试绘本/ })
  await originalCopy.waitFor()
  await stale.waitForFunction((key) => !!JSON.parse(sessionStorage.getItem(key) ?? "[]")[0]?.targets?.[0]?.loanDate, storageKey)
  assert.ok(await originalCopy.isDisabled())
  loans[0].loanDate = "2030-04-01"
  loans[0].dueDate = "2030-05-01"
  await stale.reload()
  await stale.getByRole("tab", { name: "我的", exact: true }).click()
  await staleButton("当前借阅").click()
  await originalCopy.check()
  assert.ok(await staleButton("续借").isEnabled())
  assert.ok(await staleButton("预约还书").isEnabled())

  // Keep this page mounted while its conflict endpoint switches between worker contracts.
  const [currentLoan, secondLoan] = loans.map(({ barcode, loanDate }) => ({ barcode, loanDate }))
  const dated = { loans: [currentLoan, secondLoan] }
  const barcodeOnly = { loans: dated.loans.map(({ barcode }) => ({ barcode })) }
  const match = (pendingTargets) => ({ operationId: randomUUID(), path: returnPath, state: "uncertain", pendingTargets })
  const previousDates = match([
    { barcode: currentLoan.barcode, loanDate: secondLoan.loanDate },
    { barcode: secondLoan.barcode, loanDate: currentLoan.loanDate },
  ])
  const otherCopy = { barcode: loans[2].barcode, loanDate: secondLoan.loanDate }
  const unrelated = [previousDates, match([otherCopy]), match([{ barcode: otherCopy.barcode }]), match([])]
  const emptyLookup = "当前儿童和读者证下没有可核对的原操作。"
  const retryLookup = staleButton("重新查找原操作")
  const storedLoans = () => stale.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "[]"), storageKey)
  const beforeRenewal = renewalWrites.length
  const beforeReturns = returnWrites.length
  await loanList.getByRole("checkbox", { name: /测试故事集/ }).check()
  async function lookupWith(handler, trigger, expectedBodies, message) {
    loanLookup = handler
    const before = lookups.length
    await trigger.click()
    await expect.poll(() => lookups.slice(before)).toEqual(expectedBodies)
    const account = stale.getByRole("tabpanel", { name: "我的", exact: true })
    await expect(account.getByText(message, { exact: true })).toBeVisible()
    assert.deepEqual(lookups.slice(before), expectedBodies)
  }
  await lookupWith(() => ok({ items: [] }), staleButton("续借"), [dated], emptyLookup)
  for (const code of ["SERVICE_UNAVAILABLE", "REQUEST_TIMEOUT", "ACCESS_DENIED"]) {
    await lookupWith(() => fail(code, code), retryLookup, [dated], code)
  }
  await lookupWith(() => { throw Error("transport failed") }, retryLookup, [dated], "请求未能完成，请检查连接后再试。")
  const legacyQuery = (code, result) => (body) =>
    body.loans.some((target) => Object.hasOwn(target, "loanDate")) ? fail(code, "查询或提交参数不正确。") : result
  for (const code of ["VALIDATION_ERROR", "ACTION_UNAVAILABLE"]) {
    await lookupWith(legacyQuery(code, ok({ items: unrelated })), retryLookup, [dated, barcodeOnly], emptyLookup)
    assert.deepEqual((await storedLoans()).map(({ id }) => id), [oldReturnId])
  }
  await lookupWith(legacyQuery("INVALID_QUERY", fail("INVALID_QUERY", "旧格式也被拒绝。")),
    retryLookup, [dated, barcodeOnly], "旧格式也被拒绝。")

  const partial = { ...match([currentLoan]), path: "member/loans/renew", state: "partially_succeeded",
    uncertain: true, items: [{ ...secondLoan, state: "succeeded" }, { ...currentLoan, state: "uncertain" }] }
  const undated = match([{ barcode: currentLoan.barcode }])
  const invalidDate = match([{ ...currentLoan, loanDate: "2030-02-31" }])
  loanLookup = legacyQuery("INVALID_QUERY", ok({ items: [...unrelated, partial, undated, invalidDate] }))
  const finalLookup = lookups.length
  await retryLookup.click()
  await expect.poll(storedLoans).toEqual([
    { id: oldReturnId, path: returnPath, targets: [oldLoan] },
    { id: partial.operationId, path: partial.path, targets: [currentLoan] },
    { id: undated.operationId, path: returnPath, targets: [{ barcode: currentLoan.barcode }] },
    { id: invalidDate.operationId, path: returnPath, targets: [{ barcode: currentLoan.barcode }] },
  ])
  assert.deepEqual(lookups.slice(finalLookup), [dated, barcodeOnly])
  await expect(originalCopy).toBeDisabled()
  const secondCopy = loanList.getByRole("checkbox", { name: /测试故事集/ })
  await expect(secondCopy).toBeEnabled()
  await expect(loanList.getByRole("checkbox", { name: /测试自然图鉴/ })).toBeEnabled()

  // A receipt with unknown pending targets still fences its category.
  const unknown = match(undefined)
  const noBarcode = match([{ loanDate: secondLoan.loanDate }])
  loanLookup = legacyQuery("INVALID_QUERY", ok({ items: [unknown, noBarcode] }))
  await staleButton("续借").click()
  await expect.poll(async () => (await storedLoans()).slice(-2)).toEqual([
    { id: unknown.operationId, path: returnPath }, { id: noBarcode.operationId, path: returnPath },
  ])
  await expect(secondCopy).toBeDisabled()
  assert.equal(renewalWrites.length, beforeRenewal + 2)
  assert.equal(returnWrites.length, beforeReturns)

  assert.deepEqual(unexpected, [])
  assert.deepEqual(errors, [])
  assert.equal(await page.locator("vite-error-overlay, nextjs-portal").count(), 0)
  console.log(
    "PASS member targets, checkout, reload, cart row replacement, loan conflict rollback, renewal, and desktop/mobile return booking; 0 replays",
  )
} finally {
  await browser.close()
}
