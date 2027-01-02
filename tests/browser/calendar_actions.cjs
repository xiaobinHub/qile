// Align a rendered date below the weekday bar, then let the calendar record
// the visible week before changing views.
async function scrollMonthToDate(page, date) {
  await page.locator(`[data-cell-day="${date}"]`).evaluate(async (cell) => {
    const calendar = cell.closest("#monthCalendar")
    const header = calendar.querySelector(".weekday-row")
    const offset = cell.getBoundingClientRect().top - header.getBoundingClientRect().bottom
    if (Math.abs(offset) < 1) return
    await new Promise((resolve) => {
      calendar.addEventListener(
        "scroll",
        () => requestAnimationFrame(() => requestAnimationFrame(resolve)),
        { once: true },
      )
      calendar.scrollTop += offset
    })
  })
}

async function openCalendarWeek(page, date) {
  if (await page.locator("#weekCalendar").count()) await page.locator('[data-mode="month"]').click()
  await scrollMonthToDate(page, date)
  await page.locator('[data-mode="week"]').click()
  await page.locator(`[data-week-day="${date}"]`).waitFor()
}

module.exports = { scrollMonthToDate, openCalendarWeek }
