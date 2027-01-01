/** Return checkout through the plugin entry point, with in-memory assets and library responses. */
import assert from "node:assert/strict"
import { before, after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { chromium, devices, expect, webkit } from "playwright/test"
import { build } from "vite"
import { pluginViteConfig } from "../../scripts/plugin_vite_config.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const origin = "http://return-address.test"
const ipad = process.env.TOUCH_BROWSER === "webkit"
const primary = { id: "11", name: "寄件甲", phone: "13900000001", province: "广东省", city: "佛山市",
  area: "禅城区", town: "", detail: "样例街一号", isDefault: true }
const alternate = { ...primary, id: "12", name: "寄件乙", isDefault: false }
const library = { code: "FS001FG053", name: "样例书库", contactName: "馆员", contactPhone: "075700000001", address: "书库一号" }
const loanKey = { barcode: "FS1001", loanDate: "2030-01-01", dueDate: "2030-02-01", renewCount: 0 }
const loan = { ...loanKey, title: "样例绘本", status: "on_loan", author: "样例作者", volume: "1:1", cover: "", publisher: "样例出版社" }
const date = "2030-01-03"
const slot = { startTime: date + " 09:00:00", endTime: date + " 10:00:00" }
const coupon = { id: "21", libraryCode: library.code, title: "免邮券", remaining: 1, status: "usable" }
const ok = (data) => ({ ok: true, data })
const invalidAddress = { ok: false, error: { code: "RETURN_ADDRESS_INVALID", message: "寄件地址已变化。" } }
const unavailable = { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "" } }
const files = new Map()
let browser

before(async () => {
  const [bundle] = await build({
    ...pluginViteConfig(root, "zhishudali"),
    logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"' },
    build: { write: false, lib: { entry: root + "plugins/zhishudali/frontend/entry.ts", formats: ["es"], fileName: () => "plugin.js" } },
  })
  for (const file of bundle.output) {
    files.set("/" + file.fileName, file.type === "chunk"
      ? { body: file.code, contentType: "application/javascript" }
      : { body: file.source, contentType: "text/css" })
  }
  const styles = [...files.keys()].filter((key) => key.endsWith(".css")).map((key) => `<link rel="stylesheet" href="${key}">`).join("")
  files.set("/", { contentType: "text/html", body: `<!doctype html><meta charset="utf-8"><title>还书地址回归</title>${styles}
    <style>html,body,#app,#app>.zhishudali-ui{height:100%;margin:0}</style><main id="app"></main><div id="overlay"></div>
    <script type="module">import {mount} from "/plugin.js";
      let active = true, listener;
      window.setVisible = (next) => { active = next; listener(next) };
      mount(document.querySelector("#app"), {
        child:{id:"return-fixture",name:"样例"}, releaseId:"fixture", signal:new AbortController().signal,
        isActive:()=>active, onVisibility:(fn)=>{listener=fn;return ()=>{}}, overlay:document.querySelector("#overlay"), notify:()=>{},
        api:async (path,init)=> (await fetch("/mock/"+path,{method:init.method,body:JSON.stringify(init.body)})).json()
      });</script>` })
  browser = await (ipad ? webkit : chromium).launch()
})
after(() => browser?.close())

async function openCheckout(t, initial = [alternate, primary]) {
  const page = await browser.newPage({
    ...(ipad ? devices["iPad (gen 7)"] : { viewport: { width: 1150, height: 850 } }),
    serviceWorkers: "block",
  })
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  const mock = { rows: initial, contextReads: 0, options: [], writes: [] }
  function response(path, body) {
    switch (path) {
      case "reading/list": return ok({ items: [], next: null, revision: 0 })
      case "auth/status": return ok({ status: "connected", configured: true, bindingRevision: 4 })
      case "catalog/find":
      case "orders/history": return ok({ items: [], pagination: { page: 1, total: 0, pages: 0, hasNextPage: false } })
      case "catalog/categories":
      case "checkout/receipts":
      case "member/cart": return ok({ items: [] })
      case "catalog/libraries": return ok({ items: [library] })
      case "member/loans": return ok({ items: [loan], maxRenewBatch: 40, maxReturnBatch: 20 })
      case "returns/context":
        mock.contextReads++
        assert.deepEqual(body.items, [loanKey])
        if (mock.unavailable === path) return unavailable
        return ok({ items: [loan], libraries: [library], addresses: mock.rows })
      case "returns/options": {
        const address = mock.rows.find((row) => row.id === body.addressId)
        assert.equal(body.libraryCode, library.code)
        const deliveryRevision = (mock.options.length + 1).toString(16).padStart(64, "0")
        mock.options.push({ id: body.addressId, deliveryRevision })
        if (mock.unavailable === path) return unavailable
        if (!address || mock.rejectOptions) {
          mock.rejectOptions = false
          return invalidAddress
        }
        return ok({ address, library, days: [{ date, slots: [slot] }], coupons: [coupon], deliveryRevision })
      }
      case "member/loans/return":
        mock.writes.push(body)
        return mock.rejectSubmit ? invalidAddress : ok({ ok: true })
      case "member/addresses/save": return mock.save(body)
      default:
        if (path.startsWith("member/operations/") && mock.receipt) return mock.receipt(path)
        throw Error("Unexpected mock API " + path)
    }
  }
  const held = new Map()
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    assert.equal(url.origin, origin)
    if (files.has(url.pathname)) return route.fulfill(files.get(url.pathname))
    assert.ok(url.pathname.startsWith("/mock/"), request.url())
    const path = url.pathname.replace(/^\/mock\/(?:binding\/4\/)?/, "")
    const json = response(path, request.postDataJSON())
    const gate = held.get(path)
    if (gate) {
      held.delete(path)
      gate.request = request
      await gate.release.promise
    }
    return route.fulfill({ json })
  })
  const paint = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  function holdNext(path) {
    const gate = { release: Promise.withResolvers() }
    held.set(path, gate)
    const waitForRead = () => expect.poll(() => !!gate.request, { message: "Waiting for mock " + path }).toBe(true)
    return {
      waitForRead,
      async finish() {
        await waitForRead()
        gate.release.resolve()
        await (await gate.request.response()).finished()
        await paint()
      },
    }
  }
  async function refresh() {
    await page.evaluate(() => window.setVisible(false))
    await paint()
    const reading = page.waitForRequest(/\/returns\/context$/)
    await page.evaluate(() => window.setVisible(true))
    return reading
  }
  await page.goto(origin)
  await page.getByRole("tab", { name: "我的", exact: true }).click()
  await page.getByRole("button", { name: "当前借阅", exact: true }).click()
  await page.getByRole("checkbox", { name: /样例绘本/ }).check()
  await page.getByRole("button", { name: "预约还书", exact: true }).click()
  const review = page.getByRole("region", { name: "确认还书" })
  const card = review.getByRole("region", { name: "寄件地址" })
  const day = review.getByRole("combobox", { name: "上门日期" })
  const time = review.getByRole("combobox", { name: "上门时段" })
  const submit = review.getByRole("button", { name: "提交预约" })
  const picker = page.getByRole("dialog", { name: /寄件地址/ })
  const draft = picker.getByRole("combobox", { name: "寄件地址" })
  const confirm = picker.getByRole("button", { name: "确定", exact: true })
  async function openPicker() {
    await card.getByRole("button", { name: /寄件地址/ }).click()
  }
  async function choose(id) {
    await openPicker()
    await draft.selectOption(id)
    await confirm.click()
  }
  async function fillNewAddress() {
    const editor = page.getByRole("dialog", { name: "新增地址", exact: true })
    await editor.getByLabel("收件人姓名").fill("新寄件人")
    await editor.getByLabel("手机号").fill(primary.phone)
    await editor.getByLabel("城市", { exact: true }).selectOption(primary.city)
    await editor.getByLabel("区／县", { exact: true }).selectOption(primary.area)
    await editor.getByLabel("详细地址").fill("隔离样例新地址")
    return editor
  }
  async function chooseSlot() {
    await day.selectOption(date)
    await time.selectOption(slot.startTime + "/" + slot.endTime)
    await expect(submit).toBeEnabled()
  }
  async function manual() {
    await expect(card.getByRole("button", { name: "选择寄件地址" })).toBeEnabled()
    await expect(card.locator(".zsd-address-summary")).toHaveCount(0)
    await expect(day).toHaveCount(0)
    await expect(submit).toBeDisabled()
  }
  async function book(id) {
    const latest = mock.options.at(-1)
    assert.equal(latest.id, id)
    const count = mock.writes.length
    await submit.click()
    await expect(review).toHaveCount(0)
    assert.equal(mock.writes.length, count + 1)
    const { operationId, ...body } = mock.writes.at(-1)
    assert.ok(operationId)
    assert.deepEqual(body, { items: [loanKey], addressId: id, libraryCode: library.code, couponId: coupon.id,
      pickupStartTime: slot.startTime, pickupEndTime: slot.endTime, deliveryRevision: latest.deliveryRevision })
  }
  return { review, mock, card, day, time, submit, draft, picker, confirm, refresh, holdNext,
    openPicker, choose, fillNewAddress, chooseSlot, manual, book }
}

test("initial selection uses the first row or current default and stops if that sender disappears", async (t) => {
  const r = await openCheckout(t, [alternate, { ...primary, isDefault: false }])
  await expect(r.day).toHaveValue("")
  assert.equal(r.mock.options.at(-1).id, alternate.id)
  r.mock.rows = [alternate, primary]
  await r.refresh()
  await expect(r.card).toContainText(primary.name)
  await expect(r.day).toHaveValue("")
  r.mock.rows = [alternate]
  await r.refresh()
  await r.manual()
  assert.deepEqual(r.mock.options.map(({ id }) => id), [alternate.id, primary.id])
})

test("confirming the default pins it, and a removed sender stays cleared across out-of-order refreshes", async (t) => {
  const r = await openCheckout(t)
  await expect(r.day).toHaveValue("")
  assert.equal(r.mock.options.at(-1).id, primary.id)
  await r.openPicker()
  await expect(r.draft).toHaveValue(primary.id)
  await r.confirm.click()
  r.mock.rows = [{ ...alternate, isDefault: true }, { ...primary, isDefault: false }]
  await r.refresh()
  await r.chooseSlot()
  await expect(r.card).toContainText(primary.name)
  const count = r.mock.options.length
  const oldContext = r.holdNext("returns/context")
  await r.refresh()
  await oldContext.waitForRead()
  await expect(r.submit).toBeDisabled()
  r.mock.rows = [alternate]
  await r.refresh()
  await r.manual()
  await oldContext.finish()
  r.mock.rows = [alternate, primary]
  await r.refresh()
  await r.manual()
  assert.equal(r.mock.options.length, count)
  await r.openPicker()
  await expect(r.draft).toHaveValue("")
  await expect(r.confirm).toBeDisabled()
  await r.draft.selectOption(primary.id)
  r.mock.rows = [alternate]
  await r.refresh()
  await expect(r.draft).toHaveValue("")
  r.mock.rows = [alternate, primary]
  await r.refresh()
  await expect(r.draft).toBeEnabled()
  await expect(r.confirm).toBeDisabled()
  await r.draft.selectOption(primary.id)
  await r.confirm.click()
  await expect(r.day).toHaveValue("")
  await expect(r.time).toBeDisabled()
  await expect(r.submit).toBeDisabled()
  assert.equal(r.mock.writes.length, 0)
  await r.chooseSlot()
  await r.book(primary.id)
})

for (const scenario of ["verified", "verified receipt", "missing ID", "removed ID", "unidentified receipt"]) {
  test(`saving alongside a concurrent lookalike (${scenario})`, async (t) => {
    const r = await openCheckout(t, scenario === "verified" ? [] : [alternate, primary])
    if (scenario === "verified") await r.card.getByRole("button", { name: "新增地址" }).click()
    else {
      await r.chooseSlot()
      await r.openPicker()
      await r.picker.getByRole("button", { name: "新增地址" }).click()
    }
    const editor = await r.fillNewAddress()
    const before = r.mock.options.length
    // This read still has the pre-save list when the verified save and its refresh finish.
    const oldContext = scenario === "verified" ? r.holdNext("returns/context") : undefined
    if (oldContext) {
      await r.refresh()
      await oldContext.waitForRead()
    }
    const beforeSave = r.mock.contextReads
    let saves = 0
    r.mock.save = ({ input, operationId }) => {
      saves++
      const saved = { ...input, id: "31", isDefault: false }
      const twin = { ...saved, id: "32" }
      const items = [primary, twin, saved]
      r.mock.rows = scenario === "removed ID" ? [primary, twin] : items
      if (scenario === "unidentified receipt" || scenario === "verified receipt") {
        r.mock.receipt = (path) => {
          assert.equal(path, "member/operations/" + operationId)
          if (scenario === "verified receipt")
            return ok({ operationId, path: "member/addresses/save", state: "succeeded", savedAddressId: saved.id })
          return ok({ state: "succeeded", savedAddressId: twin.id })
        }
        return {}
      }
      return ok({ items, ...(scenario === "missing ID" ? {} : { savedAddressId: saved.id }) })
    }
    await editor.getByRole("button", { name: "保存地址" }).click()
    await expect(editor).toHaveCount(0)
    const verified = scenario === "verified" || scenario === "verified receipt"
    const id = verified ? "31" : primary.id
    if (!verified) {
      await r.manual()
      assert.equal(r.mock.options.length, before)
      await r.openPicker()
      await expect(r.draft).toHaveValue("")
      await expect(r.confirm).toBeDisabled()
      await r.draft.selectOption(id)
      await r.confirm.click()
    }
    await expect(r.day).toHaveValue("")
    if (oldContext) await oldContext.finish()
    await expect(r.card).toContainText(verified ? "新寄件人" : primary.name)
    await expect(r.submit).toBeDisabled()
    assert.equal(r.mock.contextReads, beforeSave + 1)
    assert.deepEqual(r.mock.options.slice(before).map((read) => read.id), [id])
    assert.equal(saves, 1)
    await r.chooseSlot()
    await r.book(id)
  })
}

test("closing a pending save requires reselection and its eventual receipt preserves the later choice", async (t) => {
  const r = await openCheckout(t)
  await r.chooseSlot()
  await r.openPicker()
  await r.picker.getByRole("button", { name: "新增地址" }).click()
  const editor = await r.fillNewAddress()
  let resolved = false
  r.mock.save = ({ input, operationId }) => {
    r.mock.rows = [primary, alternate, { ...input, id: "31" }]
    r.mock.receipt = (path) => {
      assert.equal(path, "member/operations/" + operationId)
      return ok({ operationId, path: "member/addresses/save", state: resolved ? "succeeded" : "uncertain",
        ...(resolved ? { savedAddressId: "31" } : {}) })
    }
    return {}
  }
  await editor.getByRole("button", { name: "保存地址" }).click()
  await expect(editor.getByRole("button", { name: "核对操作结果" })).toBeEnabled()
  await editor.getByRole("button", { name: "取消", exact: true }).click()
  await r.manual()
  await r.choose(alternate.id)
  await r.chooseSlot()
  resolved = true
  const refreshed = r.holdNext("returns/context")
  await r.review.getByRole("button", { name: "核对操作结果" }).click()
  await refreshed.waitForRead()
  await expect(r.submit).toBeDisabled()
  await refreshed.finish()
  await expect(r.card).toContainText(alternate.name)
  await expect(r.day).toHaveValue("")
  await r.chooseSlot()
  await r.book(alternate.id)
})

test("cancelling an unsaved address draft keeps the chosen sender and slot", async (t) => {
  const r = await openCheckout(t)
  await r.chooseSlot()
  await r.openPicker()
  await r.picker.getByRole("button", { name: "新增地址" }).click()
  const editor = await r.fillNewAddress()
  await editor.getByRole("button", { name: "取消", exact: true }).click()
  await expect(r.draft).toHaveValue(primary.id)
  await r.confirm.click()
  await expect(r.submit).toBeEnabled()
  assert.equal(r.mock.options.length, 1)
  await r.book(primary.id)
})

for (const staleError of [false, true]) {
  test(`late options ${staleError ? "rejection" : "success"} cannot replace a newer sender or slot`, async (t) => {
    const r = await openCheckout(t)
    await r.chooseSlot()
    const oldOptions = r.holdNext("returns/options")
    r.mock.rejectOptions = staleError
    await r.choose(alternate.id)
    await oldOptions.waitForRead()
    await expect(r.submit).toBeDisabled()
    await r.choose(primary.id)
    await expect(r.day).toHaveValue("")
    // A delayed success for the same ID must still lose to that sender's newer delivery revision.
    const latestSender = staleError ? primary : alternate
    if (!staleError) await r.choose(alternate.id)
    await r.chooseSlot()
    await oldOptions.finish()
    await expect(r.card).toContainText(latestSender.name)
    await r.book(latestSender.id)
  })
}

for (const path of ["returns/options", "returns/context"]) {
  test(`empty-message ${path} failure blocks cached pickup slots until a fresh selection`, async (t) => {
    const r = await openCheckout(t)
    await r.chooseSlot()
    const optionsFailure = path === "returns/options"
    const expectedSender = optionsFailure ? alternate : primary
    const initialRead = r.mock.options.at(-1)
    assert.equal(initialRead.id, primary.id)

    async function expectBlocked() {
      await expect(r.day).toHaveCount(0)
      await expect(r.time).toHaveCount(0)
      await expect(r.submit).toBeDisabled()
      assert.equal(r.mock.writes.length, 0)
    }

    r.mock.unavailable = path
    const failure = r.holdNext(path)
    if (optionsFailure) await r.choose(alternate.id)
    else await r.refresh()
    await failure.finish()
    await expectBlocked()
    const alert = r.review.getByRole("alert")
    await expect(alert).toContainText(optionsFailure ? "配送选项加载失败" : "还书确认信息加载失败")
    await expect(r.card).toContainText(expectedSender.name)
    if (optionsFailure) assert.equal(r.mock.options.at(-1).id, alternate.id)
    else assert.equal(r.mock.options.length, 1)

    r.mock.unavailable = undefined
    const pending = r.holdNext("returns/options")
    await alert.getByRole("button", { name: "重试" }).click()
    await pending.waitForRead()
    await expectBlocked()
    await pending.finish()
    await expect(r.day).toHaveValue("")
    await expect(r.time).toBeDisabled()
    await r.day.selectOption(date)
    await expect(r.time).toHaveValue("")
    await expect(r.submit).toBeDisabled()
    assert.equal(r.mock.writes.length, 0)
    assert.notEqual(r.mock.options.at(-1).deliveryRevision, initialRead.deliveryRevision)
    await r.time.selectOption(slot.startTime + "/" + slot.endTime)
    await r.book(expectedSender.id)
    assert.equal(r.mock.writes.length, 1)
  })
}

test("rejected sender requires manual selection even when the next context still lists it", async (t) => {
  const r = await openCheckout(t)
  await r.chooseSlot()
  r.mock.rejectSubmit = true
  await r.submit.click()
  await r.manual()
  r.mock.rejectSubmit = false
  r.mock.rejectOptions = true
  await r.choose(primary.id)
  await r.manual()
  await r.choose(alternate.id)
  await expect(r.day).toHaveValue("")
  await expect(r.submit).toBeDisabled()
  await r.chooseSlot()
  await r.book(alternate.id)
  assert.deepEqual(r.mock.writes.map(({ addressId }) => addressId), [primary.id, alternate.id])
})
