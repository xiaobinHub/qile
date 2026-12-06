/** Standalone UI regression. All page assets and every library response are provided in memory. */
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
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
let discoverable = [],
  failLookup = false

function libraryApi(path, { body = {} } = {}) {
  const route = path.replace(/^binding\/4\//, "")
  switch (route) {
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
    case "member/favorites":
      return ok({ items: favorites })
    case "member/addresses":
      return ok({ items: [address, alternate] })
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
  assert.ok(await button("核对订单").isDisabled())
  await button("更改地址").click()
  const picker = page.getByRole("dialog", { name: "更换收货地址" })
  assert.ok(await picker.locator('input[value="11"]').isDisabled())
  await picker.locator('input[value="12"]').check()
  await picker.getByRole("button", { name: "使用此地址" }).click()
  await button("核对订单").click()
  await button("确认提交").waitFor()
  assert.ok(await button("确认提交").isEnabled())
  assert.equal(writes.length, writeCount)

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
  assert.equal(lookups.length, 1)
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
  await freshButton("核对订单").click()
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
  await freshButton("确认提交").click()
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
  assert.equal(submissions.length, 1)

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

  assert.deepEqual(unexpected, [])
  assert.deepEqual(errors, [])
  assert.equal(await page.locator("vite-error-overlay, nextjs-portal").count(), 0)
  console.log(
    "PASS member targets, concurrent status, scoped checkout, reload, legacy records, partial batch and cart row replacement; 0 replays",
  )
} finally {
  await browser.close()
}
