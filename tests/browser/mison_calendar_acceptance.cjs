const assert = require("node:assert/strict")
const path = require("node:path")
const AxeBuilder = require("@axe-core/playwright").default

exports.createCalendarFixture = function () {
  let mode = "normal"
  let resourceMode = "normal"
  let changeMode = "normal"
  let orderMode = "normal"
  let currentCategoryId = "starter"
  const calls = []
  const resourceCalls = []
  const cancellations = []
  const reconciliations = []
  const changes = []
  const orders = []
  const orderChecks = []
  const pendingOrders = new Map()
  const coursewarePages = []
  const pendingChanges = new Map()
  const staleBookings = new Map()
  const pending = new Map()
  const newCourses = [
    { id: "502", title: "测试新课件 A", categoryName: "英语", learned: true },
    { id: "503", title: "测试新课件 B", categoryName: "英语" },
    { id: "504", title: "测试已预约课件", categoryName: "英语", reserved: true },
  ]
  const lesson = (key, date, time, status = "upcoming") => ({
    key,
    cid: key,
    teacher: {
      id: "calendar-teacher",
      name: "Jenyy",
      avatarUrl: "https://mp.mison.cn/avatars/calendar.png",
    },
    courseware: {
      id: key,
      title:
        key === "calendar-0" ? "PU027 U3 Food shopping L7 故事与课堂练习" : `Power up 课程 ${key}`,
      categoryName: "英语",
    },
    status,
    startsAt: `${date}T${time}:00+08:00`,
    timeLabel: `${time}–${time.slice(0, 3)}${String(Number(time.slice(3)) + 25).padStart(2, "0")}`,
    snapshotVersion: "1",
    actions: {
      cancel: {
        allowed: status === "upcoming" && key !== "calendar-1",
        reason: key === "calendar-1" ? "临近上课，请在美森App确认取消规则。" : null,
      },
      changeCourseware: { allowed: status === "upcoming" && key !== "grouped", reason: null },
      adjustOrder: {
        allowed: status === "upcoming" && key !== "overlap",
        reason: key === "overlap" ? "预约课件信息不完整。" : null,
      },
    },
  })
  const records = Array.from({ length: 65 }, (_, i) =>
    lesson(
      `calendar-${i}`,
      `2026-11-${String(4 + (i % 23)).padStart(2, "0")}`,
      `${10 + Math.floor(i / 23)}:00`,
    ),
  )
  records.push(lesson("completed-same-day", "2026-11-04", "09:00", "completed"))
  records.push(lesson("completed-midnight", "2026-11-01", "00:15", "completed"))
  records.push(lesson("completed-previous-month", "2026-10-31", "23:30", "completed"))
  records.push(lesson("overlap", "2026-11-04", "10:10"))
  records.push(lesson("cancelled-hidden", "2026-11-04", "13:00", "cancelled"))
  for (let day = 1; day <= 25; day++) {
    records.push(lesson(`cancelled-october-${day}`, `2026-10-${String(day).padStart(2, "0")}`, "13:00", "cancelled"))
  }
  records.push({
    ...lesson("grouped", "2026-11-18", "19:00"),
    timeLabel: "19:00–19:55",
    lessonCount: 2,
    lessonTimes: ["19:00–19:25", "19:30–19:55"],
  })
  const cancellation = (operationId, state, message) => ({
    ok: true,
    data: { operationId, kind: "cancel", state, message, stageVersion: 1, result: null },
  })
  const changeResult = (operationId, state, message, result = null) => ({
    ok: true,
    data: { operationId, kind: "change-courseware", state, message, stageVersion: 1, result },
  })
  const applyChange = ({ booking, course, operationId }) => {
    const previousCoursewareId = booking.courseware.id
    if (changeMode === "late-list") staleBookings.set(booking.key, structuredClone(booking))
    booking.courseware = course
    booking.snapshotVersion = String(Number(booking.snapshotVersion) + 1)
    return changeResult(operationId, "succeeded", "课件已更换。", { booking, previousCoursewareId })
  }
  return {
    calls,
    resourceCalls,
    cancellations,
    reconciliations,
    changes,
    orders,
    orderChecks,
    coursewarePages,
    setChangeMode(value) {
      changeMode = value
    },
    setOrderMode(value) {
      orderMode = value
    },
    get unresolvedOrders() {
      return Array.from(pendingOrders.values(), (result) => result.data)
    },
    async order({ method, body }) {
      assert.equal(method, "POST")
      assert.equal(body.bindingRevision, 1)
      const chosen = body.items.map(({ bookingKey, snapshotVersion }) => {
        const booking = records.find((item) => item.key === bookingKey)
        assert.equal(booking.status, "upcoming")
        assert.equal(booking.actions.adjustOrder.allowed, true)
        assert.equal(booking.snapshotVersion, snapshotVersion)
        return booking
      })
      assert.deepEqual(chosen.map((booking) => booking.startsAt), chosen.map((booking) => booking.startsAt).sort())
      orders.push(body)
      const uncertain = orderMode === "uncertain"
      await new Promise((resolve) => setTimeout(resolve, 140))
      const receipt = {
        ok: true,
        data: {
          operationId: body.operationId,
          kind: "adjust-order",
          state: uncertain ? "uncertain" : "succeeded",
          message: uncertain ? "模拟排序结果待核对" : "课程已排序。",
          stageVersion: 1,
          result: { bookingKeys: chosen.map((booking) => booking.key) },
        },
      }
      if (uncertain) pendingOrders.set(body.operationId, receipt)
      else {
        const assignments = chosen.map((booking) => booking.courseware).reverse()
        chosen.forEach((booking, index) => {
          booking.courseware = assignments[index]
          booking.snapshotVersion = String(Number(booking.snapshotVersion) + 1)
        })
      }
      return receipt
    },
    setCurrentCategoryId(value) {
      currentCategoryId = value
    },
    settleCoursewareList() {
      staleBookings.clear()
    },
    async courseware(relative, { method, body }) {
      const url = new URL(relative, "http://fixture")
      const key = decodeURIComponent(url.pathname.split("/")[2])
      const booking = records.find((record) => record.key === key)
      assert.equal(booking.status, "upcoming")
      assert.equal(booking.actions.changeCourseware.allowed, true)
      if (method === "GET") {
        assert.equal(url.searchParams.get("snapshotVersion"), booking.snapshotVersion)
        const category = url.searchParams.get("categoryId")
        if (!category) {
          return {
            ok: true,
            data: {
              currentCategoryId,
              nodes: [
                {
                  id: "cambridge",
                  name: "剑桥英语",
                  children: [
                    { id: "power1", name: "Power up 1", children: [] },
                    { id: "starter", name: "Power up starter", children: [] },
                  ],
                },
              ],
            },
          }
        }
        const cursor = url.searchParams.get("cursor")
        coursewarePages.push({ key, category, cursor })
        const page = Number(cursor ?? 1)
        assert.ok([1, 2, 3].includes(page))
        const courses = page === 2
          ? [booking.courseware, ...newCourses.filter((course) => course.id !== booking.courseware.id)]
          : []
        for (let number = (page - 1) * 20 + courses.length + 1; number <= page * 20; number++) {
          courses.push({ id: `catalog-${number}`, title: `分类课件 ${number}`, categoryName: "英语" })
        }
        return {
          ok: true,
          data: {
            items: courses.map((course) => ({
              ...course,
              learned: course.learned ?? null,
              active: true,
              selectedElsewhere: !!course.reserved || course.id === booking.courseware.id,
              previewAvailable: true,
            })),
            nextCursor: page < 3 ? String(page + 1) : null,
          },
        }
      }
      assert.equal(method, "PUT")
      assert.equal(body.snapshotVersion, booking.snapshotVersion)
      assert.equal(body.bindingRevision, 1)
      const course = newCourses.find((item) => item.id === body.coursewareId)
      assert.ok(course && !course.reserved && course.id !== booking.courseware.id)
      changes.push({ key, ...body })
      const change = { booking, course, operationId: body.operationId }
      await new Promise((resolve) => setTimeout(resolve, 140))
      if (changeMode === "reject")
        return changeResult(body.operationId, "failed", "今日更换次数已用完")
      if (changeMode === "lost") {
        pendingChanges.set(body.operationId, change)
        return {
          ok: false,
          error: {
            code: "RESULT_UNCERTAIN",
            message: "模拟更换结果待核对",
            operationId: body.operationId,
          },
        }
      }
      return applyChange(change)
    },
    get upcomingCount() {
      return records.filter((item) => item.status === "upcoming").length
    },
    cancel(relative, { method, body }) {
      assert.equal(method, "POST")
      const key = decodeURIComponent(relative.split("/")[1])
      const booking = records.find((record) => record.key === key)
      assert.equal(booking.status, "upcoming")
      assert.equal(booking.actions.cancel.allowed, true)
      assert.equal(body.bindingRevision, 1)
      assert.equal(body.snapshotVersion, booking.snapshotVersion)
      assert.equal(body.adjustLessons, false)
      assert.ok(body.operationId)
      assert.ok(cancellations.every((call) => call.key !== key))
      cancellations.push({ key, operationId: body.operationId })
      if (key === "grouped") {
        pending.set(body.operationId, booking)
        return cancellation(body.operationId, "uncertain", "模拟取消结果待核对")
      }
      booking.status = "cancelled"
      return cancellation(body.operationId, "succeeded", "课程已取消。")
    },
    reconcile(relative) {
      const operationId = relative.split("/")[1]
      if (pendingOrders.has(operationId)) {
        orderChecks.push(operationId)
        return pendingOrders.get(operationId)
      }
      const change = pendingChanges.get(operationId)
      if (change) {
        pendingChanges.delete(operationId)
        return applyChange(change)
      }
      const booking = pending.get(operationId)
      if (!booking) return null
      reconciliations.push(operationId)
      booking.status = "cancelled"
      pending.delete(operationId)
      return cancellation(operationId, "succeeded", "已核对，课程已取消。")
    },
    setResourceMode(value) {
      resourceMode = value
    },
    async resources(relative) {
      const key = decodeURIComponent(relative.split("/")[1])
      const captured = resourceMode
      const coursewareId = records.find((record) => record.key === key)?.courseware.id
      resourceCalls.push({ key, mode: captured, coursewareId })
      await new Promise((resolve) => setTimeout(resolve, captured === "slow" ? 800 : 180))
      const pdf = {
        id: key,
        title: `课程PDF-${newCourses.some((course) => course.id === coursewareId) ? coursewareId : key}`,
        action: "inline",
        mimeType: "application/pdf",
        url: "https://file.mison.cn/fixtures/touch-courseware.pdf",
        instructions: null,
        reason: null,
      }
      if (captured === "failure")
        return {
          ok: false,
          error: { code: "UPSTREAM_UNAVAILABLE", message: "模拟课程PDF读取失败" },
        }
      const items =
        captured === "empty"
          ? []
          : captured === "multiple"
            ? [pdf, { ...pdf, id: key + "-extra", title: "补充课程PDF" }]
            : captured === "instructions"
              ? [
                  {
                    id: "instructions",
                    title: "课程资料",
                    action: "instructions",
                    mimeType: null,
                    url: null,
                    instructions: "该课程暂无可在PC预览的学生PDF。",
                    reason: null,
                  },
                ]
              : [pdf]
      return { ok: true, data: { items } }
    },
    setMode(value) {
      mode = value
    },
    async handle(relative) {
      const query = new URL(relative, "http://fixture").searchParams
      const status = query.get("status")
      const page = Number(query.get("page") || "1")
      assert.ok(page >= 1)
      const captured = mode
      calls.push({ status, page, mode: captured })
      if (captured === "stale") await new Promise((resolve) => setTimeout(resolve, 700))
      if (captured === "failure" && status === "completed")
        return {
          ok: false,
          error: { code: "UPSTREAM_UNAVAILABLE", message: "模拟历史课程读取失败" },
        }
      if (captured === "stalled") {
        const newer = lesson("stall-new", "2026-11-20", "19:00", status)
        const older = lesson("stall-old", "2026-11-10", "19:00", status)
        return {
          ok: true,
          data: {
            status,
            page,
            pageSize: 100,
            complete: false,
            items: status === "upcoming" ? [newer, older] : [older, newer],
          },
        }
      }
      const items =
        captured === "empty"
          ? []
          : records
              .filter((item) => item.status === status)
              .filter((item) =>
                captured !== "order-small" || status !== "upcoming" ||
                [records[1].key, records[2].key, records[3].key, "overlap"].includes(item.key),
              )
              .sort((left, right) =>
                status === "upcoming"
                  ? left.startsAt.localeCompare(right.startsAt)
                  : right.startsAt.localeCompare(left.startsAt),
              )
              .map((item) =>
                captured === "stale"
                  ? { ...item, courseware: { ...item.courseware, title: "过期响应" } }
                  : (staleBookings.get(item.key) ?? item),
              )
      const pageSize = status === "cancelled" ? 24 : 100
      return {
        ok: true,
        data: {
          status,
          page,
          pageSize,
          complete: status !== "cancelled" || page * pageSize >= items.length,
          items: status === "cancelled" ? items.slice((page - 1) * pageSize, page * pageSize) : items,
        },
      }
    },
  }
}

exports.exerciseCalendar = async function ({ page, out, fixture }) {
  const tabs = page.getByRole("tablist", { name: "美森约课功能" })
  const calendar = page.getByRole("region", { name: "课程日历", exact: true })
  const ready = async () => {
    await page.locator('.mison-course-calendar[aria-busy="false"]').waitFor()
  }
  const screenshot = (name) =>
    page.screenshot({ path: path.join(out, name + ".png"), fullPage: false })
  const frame = () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
  await tabs.getByRole("tab", { name: "教师与约课", exact: true }).click()
  await page.locator('[data-book-teacher="demo-0"]').click()
  const stage = page.getByRole("region", { name: "约课区" })
  await stage.getByRole("button", { name: "10:00", exact: true }).click()
  await tabs.getByRole("tab", { name: "课程日历", exact: true }).click()
  await calendar.waitFor()
  await ready()
  assert.equal(
    await calendar.locator('.mison-calendar-lesson[data-status="upcoming"]').count(),
    67,
    "reads all ready pages after building",
  )
  assert.equal(await calendar.locator('.mison-calendar-lesson[data-status="completed"]').count(), 3)
  assert.equal(await calendar.locator('[data-booking-key="cancelled-hidden"]').count(), 0)
  assert.equal(
    await calendar
      .locator('[data-cell-day="2026-11-01"] [data-booking-key="completed-midnight"]')
      .count(),
    1,
    "uses business date rather than UTC date",
  )
  const mixed = calendar.locator('[data-cell-day="2026-11-04"]')
  assert.equal(await mixed.locator('[data-status="completed"]').count(), 1)
  assert.ok((await mixed.locator('[data-status="upcoming"]').count()) > 0)
  assert.notEqual(
    await mixed
      .locator('[data-status="completed"]')
      .evaluate((el) => getComputedStyle(el).backgroundColor),
    await mixed
      .locator('[data-status="upcoming"]')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor),
  )
  assert.deepEqual(
    fixture.calls.map((call) => `${call.status}:${call.page}`).sort(),
    ["completed:1", "upcoming:1"],
    "calendar loads one page of each visible status",
  )
  const cancelledButton = calendar.getByRole("button", { name: "已取消", exact: true })
  const cancelledDrawer = page.getByRole("dialog", { name: "已取消", exact: true })
  const closeCancelled = async () => {
    await cancelledDrawer.getByRole("button", { name: "关闭已取消", exact: true }).click()
    await cancelledDrawer.waitFor({ state: "hidden" })
    await cancelledButton.and(page.locator(":focus")).waitFor()
  }
  const readsBeforeHistory = fixture.calls.length
  await cancelledButton.click()
  await cancelledDrawer.getByText("Power up 课程 cancelled-hidden", { exact: true }).waitFor()
  const cancelledList = cancelledDrawer.getByRole("region", { name: "已取消课程", exact: true })
  const cancelledCards = cancelledList.locator(".mison-booking-card")
  assert.equal(await cancelledCards.count(), 20)
  assert.equal(await cancelledDrawer.getByRole("tablist").count(), 0)
  for (const name of ["预约日期筛选", "刷新预约", "加载更多课程"]) {
    assert.equal(await cancelledDrawer.getByRole("button", { name, exact: true }).count(), 0)
  }
  const historyReads = () => fixture.calls.slice(readsBeforeHistory).map((call) => `${call.status}:${call.page}`)
  const reachHistoryEnd = () => cancelledList.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    return el.scrollTop
  })
  assert.deepEqual(historyReads(), ["cancelled:1"])
  const listPosition = await reachHistoryEnd()
  await cancelledCards.nth(23).waitFor()
  assert.deepEqual(historyReads(), ["cancelled:1"], "scrolling first reveals cached records")
  assert.ok(Math.abs((await cancelledList.evaluate((el) => el.scrollTop)) - listPosition) < 3)
  await reachHistoryEnd()
  await cancelledCards.nth(25).waitFor()
  assert.deepEqual(historyReads(), ["cancelled:1", "cancelled:2"], "scrolling past the cache loads one more page")
  await closeCancelled()
  await mixed.locator('[data-booking-key="calendar-0"]').scrollIntoViewIfNeeded()
  await mixed.locator('[data-booking-key="calendar-0"] img').waitFor()
  await screenshot("calendar-month-desktop")
  const completed = mixed.locator('[data-booking-key="completed-same-day"]')
  const upcoming = mixed.locator('[data-booking-key="calendar-0"]')
  const scroll = calendar.locator(".mison-calendar-month-scroll")
  const details = page.getByRole("dialog", { name: "课程详情", exact: true })
  const viewPdf = details.getByRole("button", { name: "查看课件", exact: true })
  const cancelButton = details.getByRole("button", { name: "取消预约", exact: true })
  const changeButton = details.getByRole("button", { name: "更换课件", exact: true })
  const picker = page.getByRole("dialog", { name: "更换课件", exact: true })
  const summary = picker.locator(".mison-overlay-footer .mison-booked-courseware-summary")
  const level = picker.getByRole("complementary", { name: "当前级别", exact: true })
  const selection = picker.getByRole("region", { name: "选择课件", exact: true })
  const studiedCourse = picker.getByRole("radio", { name: /^测试新课件 A.*学过/ })
  const listHeight = () => selection.evaluate((el) => el.clientHeight)
  const currentCourseInView = () =>
    selection.getByText("当前课件", { exact: true }).evaluate((badge) => {
      const list = badge.closest("section")
      const viewport = list.getBoundingClientRect()
      const row = badge.closest(".mison-course-option").getBoundingClientRect()
      return list.scrollTop > 0 && row.top >= viewport.top && row.bottom <= viewport.bottom
    })
  const confirmChange = picker.getByRole("button", { name: "确认更换", exact: true })
  const confirm = page.getByRole("alertdialog", { name: "确认取消预约", exact: true })
  const focused = (locator) => locator.and(page.locator(":focus")).waitFor()
  const closeDetails = async () => {
    await details.getByRole("button", { name: "关闭课程详情", exact: true }).click()
    await details.waitFor({ state: "hidden" })
  }
  await completed.scrollIntoViewIfNeeded()
  const scrollBeforePdf = await scroll.evaluate((el) => el.scrollTop)
  await completed.click()
  await details.getByText("2026年11月4日 周三 09:00–09:25", { exact: true }).waitFor()
  assert.equal(await details.getByText("Jenyy 老师", { exact: true }).count(), 1)
  assert.equal(await details.getByText("已上课", { exact: true }).count(), 1)
  assert.equal(await cancelButton.count(), 0)
  assert.equal(await changeButton.count(), 0)
  assert.deepEqual(fixture.resourceCalls, [], "opening details doesn't fetch course materials")
  await viewPdf.click()
  const completedPdf = page.getByRole("dialog", { name: "课程PDF-completed-same-day", exact: true })
  await completedPdf.locator('[data-pdf-page="1"][data-rendered="true"]').waitFor()
  assert.equal(fixture.resourceCalls.at(-1).key, "completed-same-day")
  await screenshot("calendar-completed-pdf")
  await completedPdf
    .getByRole("button", { name: "关闭课程PDF-completed-same-day", exact: true })
    .click()
  await focused(viewPdf)
  await closeDetails()
  await focused(completed)
  assert.ok(Math.abs((await scroll.evaluate((el) => el.scrollTop)) - scrollBeforePdf) < 3)

  await upcoming.press("Enter")
  await details.getByText("2026年11月4日 周三 10:00–10:25", { exact: true }).waitFor()
  await details.getByText("PU027 U3 Food shopping L7 故事与课堂练习", { exact: true }).waitFor()
  const detailLabels = details.locator(".mison-booking-details-fields dt")
  assert.deepEqual(await detailLabels.allTextContents(), ["上课时间：", "课程内容："])
  assert.ok(
    await detailLabels.evaluateAll((labels) =>
      labels.every((label) => {
        const term = label.getBoundingClientRect()
        const value = label.nextElementSibling.getBoundingClientRect()
        return value.left >= term.right - 1 && term.top < value.bottom && value.top < term.bottom
      }),
    ),
    "detail labels are on the same line as their values",
  )
  await details.locator("img").waitFor()
  assert.equal(await cancelButton.isEnabled(), true)
  fixture.setCurrentCategoryId(null)
  await changeButton.click()
  await summary.getByText("当前课件：", { exact: true }).waitFor()
  await picker.getByRole("heading", { name: "暂未识别当前级别", exact: true }).waitFor()
  assert.equal(await confirmChange.isDisabled(), true)
  assert.equal(fixture.coursewarePages.length, 0, "does not fall back to another level")
  fixture.setCurrentCategoryId("starter")
  await picker.getByRole("button", { name: "重试", exact: true }).click()
  await level.getByText("Power up starter", { exact: true }).waitFor()
  await picker.getByRole("button", { name: "取消", exact: true }).click()
  await focused(changeButton)
  await screenshot("calendar-booking-details")
  await viewPdf.click()
  const upcomingPdf = page.getByRole("dialog", { name: "课程PDF-calendar-0", exact: true })
  await upcomingPdf.locator('[data-pdf-page="1"][data-rendered="true"]').waitFor()
  await upcomingPdf.getByRole("button", { name: "关闭课程PDF-calendar-0", exact: true }).click()
  fixture.setResourceMode("failure")
  await viewPdf.click()
  await details.getByText(/模拟课程PDF读取失败/).waitFor()
  fixture.setResourceMode("normal")
  const beforeDouble = fixture.resourceCalls.length
  await viewPdf.dblclick()
  await upcomingPdf.locator('[data-pdf-page="1"][data-rendered="true"]').waitFor()
  assert.equal(
    fixture.resourceCalls.length - beforeDouble,
    1,
    "double click opens a single PDF request",
  )
  await upcomingPdf.getByRole("button", { name: "关闭课程PDF-calendar-0", exact: true }).click()
  fixture.setResourceMode("multiple")
  await viewPdf.click()
  const choices = details.getByRole("group", { name: "选择课程 PDF", exact: true })
  const extraFile = choices.getByRole("button", { name: "补充课程PDF", exact: true })
  await extraFile.click()
  const extraPdf = page.getByRole("dialog", { name: "补充课程PDF", exact: true })
  await extraPdf.locator('[data-pdf-page="1"][data-rendered="true"]').waitFor()
  await extraPdf.getByRole("button", { name: "关闭补充课程PDF", exact: true }).click()
  await focused(extraFile)
  fixture.setResourceMode("instructions")
  await viewPdf.click()
  await details.getByText("该课程暂无可在PC预览的学生PDF。", { exact: true }).waitFor()
  fixture.setResourceMode("empty")
  await viewPdf.click()
  await details.getByText("该课程暂无可预览的 PDF。", { exact: true }).waitFor()
  fixture.setResourceMode("slow")
  const lateResponse = page.waitForResponse((response) =>
    response.url().endsWith("/calendar-0/resources"),
  )
  await viewPdf.click()
  await closeDetails()
  await tabs.getByRole("tab", { name: "教师与约课", exact: true }).click()
  await lateResponse
  await frame()
  assert.equal(await page.getByRole("dialog").count(), 0, "tab switch discards late PDF response")
  fixture.setResourceMode("normal")
  await tabs.getByRole("tab", { name: "课程日历", exact: true }).click()
  await ready()
  const saved = await scroll.evaluate((el) => el.scrollTop)
  await tabs.getByRole("tab", { name: "教师与约课", exact: true }).click()
  assert.equal(
    await stage.getByRole("button", { name: "10:00", exact: true }).getAttribute("aria-pressed"),
    "true",
    "tab switching preserves selected lesson",
  )
  await tabs.getByRole("tab", { name: "课程日历", exact: true }).click()
  await ready()
  await frame()
  assert.ok(
    Math.abs((await scroll.evaluate((el) => el.scrollTop)) - saved) < 3,
    "month scroll retained",
  )

  await page.setViewportSize({ width: 1060, height: 891 })
  const changeTarget = calendar.locator('[data-booking-key="calendar-2"]')
  const changeGroup = calendar.locator('[data-cell-day="2026-11-06"]')
  await changeTarget.scrollIntoViewIfNeeded()
  await frame()
  const changeDayTop = await changeGroup.evaluate((el) => el.getBoundingClientRect().top)
  const listReads = fixture.calls.length
  await changeTarget.click()
  const catalogReads = fixture.coursewarePages.length
  await changeButton.click()
  await level.getByText("Power up starter", { exact: true }).waitFor()
  assert.equal(await level.innerText(), "Power up starter")
  assert.equal(await picker.getByText("Power up 1", { exact: true }).count(), 0)
  assert.equal(await picker.getByText("当前级别：", { exact: true }).count(), 0)
  await summary.getByText("未选择", { exact: true }).waitFor()
  await studiedCourse.waitFor()
  assert.ok(await currentCourseInView(), "opening locates the current courseware on page two")
  assert.equal(await confirmChange.isDisabled(), true, "positioning leaves the choice empty")
  assert.deepEqual(fixture.coursewarePages.slice(catalogReads).map(({ cursor }) => cursor), [null, "2"])
  const desktopListHeight = await listHeight()
  assert.ok(desktopListHeight > 500, "the list fills the dialog body at 1060 × 891")
  const scrollAtPageEnd = await selection.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    return el.scrollTop
  })
  await selection.getByText("分类课件 41", { exact: true }).waitFor()
  assert.ok(
    Math.abs((await selection.evaluate((el) => el.scrollTop)) - scrollAtPageEnd) < 3,
    "loading more after user scrolling preserves their position",
  )
  await studiedCourse.check()
  for (const [name, status] of [
    [/^Power up 课程 .+ 当前课件$/, "当前课件"],
    ["测试已预约课件 预约中", "预约中"],
  ]) {
    const radio = selection.getByRole("radio", { name, exact: true })
    assert.equal(await radio.isDisabled(), true)
    assert.deepEqual(
      await radio.evaluate((control) => {
        const field = control.closest(".mison-course-option")
        const label = field.querySelector("label")
        const title = label.querySelector('[data-slot="field-label"]')
        return {
          badge: title.querySelector('[data-slot="badge"]')?.textContent,
          opaque: [field, label, title].every((part) => getComputedStyle(part).opacity === "1"),
          hasDescription: Boolean(label.querySelector('[data-slot="field-description"]')),
        }
      }),
      { badge: status, opaque: true, hasDescription: false },
    )
  }
  assert.ok(
    fixture.coursewarePages
      .filter((request) => request.key === "calendar-2")
      .every((request) => request.category === "starter"),
  )
  await summary.getByText("Power up 课程 calendar-2", { exact: true }).waitFor()
  await summary.getByText("测试新课件 A", { exact: true }).waitFor()
  assert.equal(await listHeight(), desktopListHeight, "selection keeps the list height stable")
  await screenshot("calendar-courseware-change-desktop")
  assert.equal(await picker.getByText(/剩余次数|更换次数|预览次数/).count(), 0)
  assert.ok(
    fixture.coursewarePages.some((request) => request.key === "calendar-2" && request.cursor),
  )
  fixture.setChangeMode("reject")
  await confirmChange.click()
  await picker.getByText("今日更换次数已用完", { exact: true }).waitFor()
  await summary.getByText("Power up 课程 calendar-2", { exact: true }).waitFor()
  fixture.setChangeMode("late-list")
  await confirmChange.dblclick()
  await details.getByText("测试新课件 A", { exact: true }).waitFor()
  await focused(changeButton)
  assert.equal(fixture.changes.length, 2, "one write per explicit confirmation")
  assert.equal(fixture.calls.length, listReads, "confirmed change preserves loaded calendar pages")
  await frame()
  assert.ok(
    Math.abs((await changeGroup.evaluate((el) => el.getBoundingClientRect().top)) - changeDayTop) <
      3,
  )
  await closeDetails()
  await changeTarget.getByText("测试新课件 A", { exact: true }).waitFor()
  await calendar.getByRole("button", { name: "刷新课程", exact: true }).click()
  await ready()
  await changeTarget.getByText("测试新课件 A", { exact: true }).waitFor()
  fixture.settleCoursewareList()

  fixture.setChangeMode("lost")
  await changeTarget.click()
  await changeButton.click()
  await picker.getByRole("radio", { name: /^测试新课件 B/ }).check()
  await confirmChange.click()
  await picker.getByText("模拟更换结果待核对", { exact: true }).waitFor()
  assert.equal(await confirmChange.isDisabled(), true)
  await picker.getByRole("button", { name: "核对更换结果", exact: true }).click()
  await details.getByText("测试新课件 B", { exact: true }).waitFor()
  assert.equal(fixture.changes.length, 3, "reconciliation reads the existing operation")
  await viewPdf.click()
  const changedPdf = page.getByRole("dialog", { name: "课程PDF-503", exact: true })
  await changedPdf.locator('[data-pdf-page="1"][data-rendered="true"]').waitFor()
  assert.equal(fixture.resourceCalls.at(-1).coursewareId, "503")
  await changedPdf.getByRole("button", { name: "关闭课程PDF-503", exact: true }).click()
  await closeDetails()
  await page.setViewportSize({ width: 1440, height: 1000 })

  await calendar.locator('[data-booking-key="calendar-1"]').click()
  assert.equal(await cancelButton.isDisabled(), true)
  await details.getByText("临近上课，请在美森App确认取消规则。", { exact: true }).waitFor()
  await closeDetails()

  const groupDay = calendar.locator('[data-cell-day="2026-11-18"]')
  const grouped = groupDay.locator('[data-booking-key="grouped"]')
  await grouped.scrollIntoViewIfNeeded()
  await frame()
  const groupDayTop = await groupDay.evaluate((el) => el.getBoundingClientRect().top)
  const groupMonth = await calendar.locator("h2").innerText()
  await grouped.click()
  await changeButton.click()
  await details.getByText("请在美森 App 更换课件。", { exact: true }).waitFor()
  await cancelButton.click()
  await confirm.getByText("本次将取消这笔预约的全部 2 节课时。", { exact: true }).waitFor()
  await confirm.getByText("19:00–19:25", { exact: true }).waitFor()
  await confirm.getByText("19:30–19:55", { exact: true }).waitFor()
  await confirm.getByRole("button", { name: "我再想想", exact: true }).click()
  await focused(cancelButton)
  assert.equal(fixture.cancellations.length, 0)

  await cancelButton.click()
  const cancelGroup = confirm.getByRole("button", { name: "取消整组预约", exact: true })
  await cancelGroup.click()
  await confirm.getByText("模拟取消结果待核对", { exact: true }).waitFor()
  assert.equal(await cancelGroup.isDisabled(), true)
  assert.equal(await grouped.count(), 1)
  await confirm.getByRole("button", { name: "核对取消结果", exact: true }).click()
  await details.waitFor({ state: "hidden" })
  await grouped.waitFor({ state: "detached" })
  await ready()
  await focused(groupDay)
  await frame()
  assert.equal(fixture.cancellations.length, 1)
  assert.deepEqual(fixture.reconciliations, [fixture.cancellations[0].operationId])
  assert.equal(await calendar.locator("h2").innerText(), groupMonth)
  const restoredGroupDayTop = await groupDay.evaluate((el) => el.getBoundingClientRect().top)
  assert.ok(
    Math.abs(restoredGroupDayTop - groupDayTop) < 3,
    `Cancellation keeps the calendar day in place (${groupDayTop} → ${restoredGroupDayTop})`,
  )

  await upcoming.click()
  await cancelButton.click()
  await confirm.getByRole("button", { name: "确认取消", exact: true }).click()
  await upcoming.waitFor({ state: "detached" })
  await ready()
  await focused(mixed)
  assert.deepEqual(
    fixture.cancellations.map((call) => call.key),
    ["grouped", "calendar-0"],
  )
  await cancelledButton.click()
  await cancelledDrawer.getByText("Power up 课程 grouped", { exact: true }).waitFor()
  await cancelledDrawer.getByText(/^PU027 U3 Food shopping/).waitFor()
  await closeCancelled()

  await calendar.getByRole("button", { name: "今天", exact: true }).click()
  await calendar.getByRole("button", { name: "下个月", exact: true }).click()
  await ready()
  await calendar.getByRole("heading", { name: "2026年12月", exact: true }).waitFor()
  await calendar.getByRole("button", { name: "上个月", exact: true }).click()
  await ready()
  await calendar.getByRole("heading", { name: "2026年11月", exact: true }).waitFor()
  assert.equal(await calendar.getByRole("radiogroup").count(), 0)

  fixture.setMode("failure")
  await calendar.getByRole("button", { name: "刷新课程", exact: true }).click()
  await calendar.getByText(/模拟历史课程读取失败/).waitFor()
  await ready()
  assert.ok(
    (await calendar.locator('[data-status="upcoming"].mison-calendar-lesson').count()) > 50,
    "one failed source does not discard the other",
  )
  assert.equal(await calendar.getByText(/暂无已上课或已预约/).count(), 0)
  fixture.setMode("normal")
  await calendar.getByRole("button", { name: "重试已上课课程", exact: true }).click()
  await ready()
  assert.equal(await calendar.locator('[data-status="completed"].mison-calendar-lesson').count(), 3)

  fixture.setMode("stale")
  await calendar.getByRole("button", { name: "刷新课程", exact: true }).click()
  await calendar.getByText("过期响应", { exact: true }).first().waitFor()
  fixture.setMode("normal")
  await calendar.getByRole("button", { name: "刷新课程", exact: true }).click()
  await ready()
  assert.equal(await calendar.getByText("过期响应", { exact: true }).count(), 0)
  await calendar.getByRole("button", { name: "今天", exact: true }).click()
  await ready()

  fixture.setMode("stalled")
  await calendar.getByRole("button", { name: "刷新课程", exact: true }).click()
  await calendar
    .getByText(/美森课程顺序已改变/)
    .first()
    .waitFor()
  fixture.setMode("empty")
  await calendar.getByRole("button", { name: "刷新课程", exact: true }).click()
  await calendar.getByText("本月暂无已上课或已预约的课程。", { exact: true }).waitFor()
  assert.equal(await calendar.locator(".mison-calendar-lesson").count(), 0)
  await screenshot("calendar-empty")
  fixture.setMode("normal")
  await calendar.getByRole("button", { name: "刷新课程", exact: true }).click()
  await ready()
  for (const viewport of [
    { width: 1180, height: 820 },
    { width: 820, height: 1180 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport)
    await frame()
    await calendar.getByRole("heading", { name: "2026年11月", exact: true }).waitFor()
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth + 1 &&
          document.documentElement.scrollHeight <= innerHeight + 1,
      ),
      "viewport stays contained",
    )
    const header = await tabs.boundingBox()
    const panel = await calendar.boundingBox()
    assert.ok(header.x >= 0 && header.x + header.width <= viewport.width)
    assert.ok(panel.height > 200 && panel.y + panel.height <= viewport.height + 1)
    assert.ok(
      await calendar.locator("h2").evaluate((el) => el.clientHeight < 30),
      "month heading stays on one line",
    )
    if (viewport.width === 390) {
      await calendar.locator(".mison-calendar-month-scroll").evaluate((el) => {
        el.scrollLeft = 130
      })
      await calendar.locator('[data-booking-key="calendar-2"]').click()
      const dialog = await details.boundingBox()
      assert.ok(dialog.x >= 0 && dialog.x + dialog.width <= viewport.width)
      assert.ok(await viewPdf.isVisible())
      await changeButton.click()
      await level.getByText("Power up starter", { exact: true }).waitFor()
      await studiedCourse.waitFor()
      assert.ok(await currentCourseInView(), "opening locates the current courseware on mobile")
      const mobileListHeight = await listHeight()
      assert.ok(mobileListHeight > 400, "the current level uses one row on mobile")
      await studiedCourse.check()
      await summary.getByText("测试新课件 A", { exact: true }).waitFor()
      assert.equal(await listHeight(), mobileListHeight)
      const confirmBounds = await confirmChange.boundingBox()
      assert.ok(confirmBounds && confirmBounds.y + confirmBounds.height <= viewport.height)
      await screenshot("calendar-courseware-change-mobile")
      await picker.getByRole("button", { name: "取消", exact: true }).click()
      await closeDetails()
    }
    await screenshot(`calendar-month-${viewport.width}`)
  }
  await page.setViewportSize({ width: 1440, height: 1000 })
  const axe = await new AxeBuilder({ page })
    .include(".mison-course-calendar")
    .withTags(["wcag2a", "wcag2aa"])
    .analyze()
  assert.deepEqual(
    axe.violations.map((v) => v.id),
    [],
  )
  await exerciseBookingOrder({ page, fixture, calendar, ready, screenshot })
}

async function exerciseBookingOrder({ page, fixture, calendar, ready, screenshot }) {
  const order = calendar.getByRole("button", { name: "排序", exact: true })
  const refresh = calendar.getByRole("button", { name: "刷新课程", exact: true })
  const dialog = page.getByRole("dialog", { name: "课程排序", exact: true })
  const submit = dialog.getByRole("button", { name: "一键排序", exact: true })
  const exit = dialog.getByRole("button", { name: "退出排序", exact: true })
  const first = dialog.getByRole("checkbox", { name: /^Power up 课程 calendar-1/ })
  const second = dialog.getByRole("checkbox", { name: /^测试新课件 B/ })
  const laterBooking = `calendar-${2}`
  const count = (number) => dialog.getByText(`已选 ${number} 节`, { exact: true }).waitFor()
  const close = async () => {
    await exit.click()
    await dialog.waitFor({ state: "hidden" })
    await order.and(page.locator(":focus")).waitFor()
  }

  fixture.setMode("order-small")
  await page.setViewportSize({ width: 1060, height: 891 })
  await refresh.click()
  await ready()
  const orderBox = await order.boundingBox()
  const refreshBox = await refresh.boundingBox()
  assert.ok(orderBox.x + orderBox.width <= refreshBox.x)
  await order.click()
  await count(0)
  assert.equal(await submit.isDisabled(), true)
  assert.equal(await dialog.getByRole("checkbox", { name: /^Power up 课程 overlap/ }).isDisabled(), true)
  const all = dialog.getByRole("checkbox", { name: "全选", exact: true })
  await all.check()
  await count(3)
  await close()
  assert.equal(fixture.orders.length, 0)

  await order.click()
  await count(0)
  await second.check()
  await first.check()
  await count(2)
  await screenshot("calendar-order-desktop")
  await submit.dblclick()
  await dialog.waitFor({ state: "hidden" })
  assert.equal(fixture.orders.length, 1, "a double click sends one sorting request")
  assert.deepEqual(fixture.orders[0].items.map(({ bookingKey }) => bookingKey), ["calendar-1", laterBooking])
  await calendar.locator('[data-booking-key="calendar-1"]').getByText("测试新课件 B", { exact: true }).waitFor()
  await calendar.locator(`[data-booking-key="${laterBooking}"]`).getByText(/^Power up 课程 calendar-1$/).waitFor()
  await calendar.locator('[data-booking-key="calendar-3"]').getByText(/^Power up 课程 calendar-3$/).waitFor()

  await page.setViewportSize({ width: 390, height: 844 })
  fixture.setOrderMode("uncertain")
  await order.click()
  await first.check()
  const box = await dialog.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 845)
  await screenshot("calendar-order-mobile")
  await submit.click()
  await dialog.getByText("模拟排序结果待核对", { exact: true }).waitFor()
  assert.equal(await submit.isDisabled(), true)
  await dialog.getByRole("button", { name: "核对排序结果", exact: true }).click()
  await dialog.getByText("模拟排序结果待核对", { exact: true }).waitFor()
  await close()
  await page.getByText(/上次课程排序结果待核对/).waitFor()
  assert.deepEqual(fixture.orderChecks, [fixture.orders[1].operationId])
  assert.equal(fixture.orders.length, 2, "checking an uncertain sort does not resend it")
}
