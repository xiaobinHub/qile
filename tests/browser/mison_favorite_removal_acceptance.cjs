const assert = require("node:assert/strict")

module.exports = async function exerciseFavoriteRemoval({ page, teacherListReads }) {
  const list = page.getByRole("region", { name: "老师列表", exact: true })
  const favorites = page.getByRole("switch", { name: "仅看收藏" })
  const heading = (n) => page.getByRole("heading", { name: `可约老师 · ${n}`, exact: true })
  const teacher = (index) => ({
    id: index ? `motion-${index}` : "demo-0",
    name: index ? `Test Teacher ${index}` : "Jenyy",
    intro: "",
    avatarUrl: null,
    labels: [],
    favorite: true,
    recommended: false,
    lessonMinutes: 25,
    nextAvailable: null,
  })
  const star = (index) =>
    list.getByRole("button", { name: `取消收藏${teacher(index).name}`, exact: true })
  let items = []
  let rejectRemoval = false
  let heldRemoval = null
  await page.route(/\/runtime\/teachers\?favoritesOnly=1$/, (route) =>
    route.fulfill({
      json: { ok: true, data: { items, total: items.length, nextCursor: null, complete: true } },
    }),
  )
  await page.route(/\/runtime\/teachers\/(?:motion-\d+|demo-0)\/favorite$/, async (route) => {
    assert.equal(route.request().method(), "PUT")
    assert.equal(route.request().postDataJSON().favorite, false)
    if (heldRemoval) await heldRemoval
    if (rejectRemoval) {
      return route.fulfill({
        json: { ok: false, error: { code: "UPSTREAM_REJECTED", message: "模拟取消收藏失败" } },
      })
    }
    const id = new URL(route.request().url()).pathname.split("/").at(-2)
    items = items.filter((row) => row.id !== id)
    return route.fulfill({ json: { ok: true, data: { teacherId: id, favorite: false } } })
  })

  const show = async (size) => {
    if (await favorites.isChecked()) {
      await favorites.uncheck()
      await heading(6).waitFor()
    }
    items = Array.from({ length: size }, (_, index) => teacher(index))
    await favorites.check()
    await heading(size).waitFor()
  }
  const startProbe = (target, anchor, next, position) =>
    list.evaluate(
      (viewport, { target, anchor, next, position }) => {
        const card = (id) =>
          id &&
          viewport.querySelector(`[data-book-teacher="${id}"]`)?.closest(".mison-teacher-card")
        const targetCard = card(target)
        const anchorCard = card(anchor)
        const nextCard = card(next)
        if (position === "bottom") viewport.scrollTop = viewport.scrollHeight
        else if (position !== "current")
          viewport.scrollTop +=
            targetCard.getBoundingClientRect().top - viewport.getBoundingClientRect().top - position
        const measure = () => ({
          top: viewport.scrollTop,
          outerTop: scrollY,
          viewportTop: viewport.getBoundingClientRect().top,
          target: targetCard.isConnected ? targetCard.getBoundingClientRect().toJSON() : null,
          anchor: anchorCard?.getBoundingClientRect().toJSON(),
          next: nextCard?.getBoundingClientRect().toJSON(),
          exit: !!viewport.parentElement.querySelector(".mison-teacher-motion .mison-teacher-card"),
          empty: !!viewport.closest(".mison-teachers").querySelector(".mison-empty"),
          moving: (nextCard?.getAnimations().length ?? 0) > 0,
        })
        const probe = { before: measure(), measure, frames: [], running: true }
        window.__favoriteRemoval = probe
        const sample = () => {
          if (!probe.running) return
          probe.frames.push(measure())
          requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
      },
      {
        target: teacher(target).id,
        anchor: anchor && teacher(anchor).id,
        next: next && teacher(next).id,
        position,
      },
    )
  const finishProbe = () =>
    page.evaluate(() => {
      const probe = window.__favoriteRemoval
      probe.running = false
      return { before: probe.before, frames: probe.frames, after: probe.measure() }
    })
  const unchanged = (actual, before) => {
    assert.ok(Math.abs(actual.x - before.x) <= 1)
    assert.ok(Math.abs(actual.y - before.y) <= 1)
  }
  const remove = async ({ target, anchor, next, position, keyboard = false, reduced = false }) => {
    await startProbe(target, anchor, next, position)
    const reads = teacherListReads()
    const remaining = items.length - 1
    if (keyboard) await star(target).press("Space")
    else await star(target).click()
    await heading(remaining).waitFor()
    const { before, frames, after } = await finishProbe()
    assert.equal(after.target, null)
    assert.ok(before.top > 0)
    assert.equal(teacherListReads(), reads)
    assert.equal(
      frames.some((frame) => frame.exit),
      !reduced,
      "only visible removals retire with motion",
    )
    assert.equal(after.exit, false)
    for (const frame of [...frames, after]) {
      assert.equal(frame.outerTop, before.outerTop)
      if (anchor) unchanged(frame.anchor, before.anchor)
    }
    if (position === "bottom") {
      assert.ok(
        Math.abs(after.top - before.top) <= 1,
        "a shorter list keeps the view at its anchor",
      )
      await list.evaluate((element) => {
        element.scrollTop = 0
      })
      await page.waitForFunction(
        () => document.querySelector(".mison-teacher-tail")?.offsetHeight === 0,
      )
    }
    if (next && !reduced)
      assert.ok(
        frames.some((frame) => frame.moving),
        "the next card slides into place",
      )
    if (next && !anchor) unchanged(after.next, before.target)
    if (keyboard)
      assert.equal(
        await star(next ?? anchor).evaluate((element) => element === document.activeElement),
        true,
      )
  }

  await page.setViewportSize({ width: 1148, height: 690 })
  await show(13)
  await remove({ target: 7, anchor: 6, next: 8, position: 150, keyboard: true })
  await show(13)
  await remove({ target: 6, next: 7, position: 0 })
  await show(13)
  await remove({ target: 12, anchor: 11, position: "bottom" })

  await show(13)
  await page.locator('[data-book-teacher="demo-0"]').click()
  const sidebar = page.locator(".mison-teachers.is-sidebar")
  await sidebar.waitFor()
  await page
    .getByRole("region", { name: "约课区" })
    .getByRole("button", { name: "10:00", exact: true })
    .waitFor()
  await remove({ target: 6, anchor: 5, next: 7, position: 130 })
  await remove({ target: 12, anchor: 11, position: "bottom", keyboard: true })

  rejectRemoval = true
  await startProbe(5, 4, 7, 130)
  await star(5).click()
  await page.getByText("模拟取消收藏失败", { exact: true }).waitFor()
  const failure = await finishProbe()
  unchanged(failure.after.target, failure.before.target)
  assert.equal(failure.after.top, failure.before.top)
  assert.ok(failure.frames.every((frame) => !frame.exit))
  rejectRemoval = false

  await show(13)
  let confirmRemoval
  heldRemoval = new Promise((resolve) => {
    confirmRemoval = resolve
  })
  try {
    const sent = page.waitForRequest((request) => request.url().endsWith("/motion-3/favorite"))
    await star(3).click()
    await sent
    await list.evaluate((viewport) => {
      const card = viewport.querySelector('[data-teacher-id="motion-9"]')
      viewport.scrollTop +=
        card.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 80
    })
    await startProbe(3, 9, null, "current")
  } finally {
    confirmRemoval()
    heldRemoval = null
  }
  await heading(12).waitFor()
  const offscreen = await finishProbe()
  assert.ok(offscreen.before.target.bottom < offscreen.before.viewportTop)
  assert.equal(offscreen.after.target, null)
  for (const frame of [...offscreen.frames, offscreen.after]) {
    assert.equal(frame.exit, false)
    assert.equal(frame.outerTop, offscreen.before.outerTop)
    unchanged(frame.anchor, offscreen.before.anchor)
  }

  await show(13)
  await startProbe(6, 5, 7, 130)
  await list.evaluate((viewport) => {
    const layer = viewport.parentElement.querySelector(".mison-teacher-motion")
    const next = viewport.querySelector('[data-teacher-id="motion-8"] .mison-star')
    const observer = new MutationObserver(() => {
      if (!layer.childElementCount) return
      observer.disconnect()
      next.click()
    })
    observer.observe(layer, { childList: true })
  })
  await star(6).click()
  await heading(11).waitFor()
  const rapid = await finishProbe()
  for (const frame of [...rapid.frames, rapid.after]) {
    assert.equal(frame.top, rapid.before.top)
    unchanged(frame.anchor, rapid.before.anchor)
  }
  assert.equal(await star(8).count(), 0)

  await page.getByRole("button", { name: "收起约课区", exact: true }).click()
  await show(1)
  await startProbe(0, null, null, "current")
  await star(0).press("Space")
  await page.getByRole("heading", { name: "没有匹配的老师", exact: true }).waitFor()
  const last = await finishProbe()
  assert.ok(last.frames.some((frame) => frame.exit))
  assert.ok(last.frames.every((frame) => !frame.exit || !frame.empty))
  assert.equal(last.after.target, null)
  assert.equal(last.after.empty, true)
  assert.equal(await list.evaluate((element) => document.activeElement === element), true)

  await show(13)
  await page.emulateMedia({ reducedMotion: "reduce" })
  await remove({ target: 12, anchor: 11, position: "bottom", reduced: true })
}
