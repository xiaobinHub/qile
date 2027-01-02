const kinds = ["holiday", "break", "makeup"] as const
type HolidayKind = (typeof kinds)[number]
export type NationalHoliday = Readonly<{ name: string; kind: HolidayKind }>

const nationalDays = new Map<string, NationalHoliday>()

// Keys are civil dates as displayed in the calendar, including any cross-year adjustments.
// Record only statutory dates, the remaining announced days off and makeup workdays.
function festival(name: string, dates: Partial<Record<HolidayKind, string[]>>) {
  for (const kind of kinds) {
    for (const date of dates[kind] ?? []) {
      if (nationalDays.has(date)) throw new Error(`重复的节假日安排：${date}`)
      nationalDays.set(date, { name, kind })
    }
  }
}

// 国办发明电〔2025〕7号 https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
festival("元旦", {
  holiday: ["2026-01-01"],
  break: ["2026-01-02", "2026-01-03"],
  makeup: ["2026-01-04"],
})
festival("春节", {
  holiday: ["2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19"],
  break: ["2026-02-15", "2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23"],
  makeup: ["2026-02-14", "2026-02-28"],
})
festival("清明节", {
  holiday: ["2026-04-05"],
  break: ["2026-04-04", "2026-04-06"],
})
festival("劳动节", {
  holiday: ["2026-05-01", "2026-05-02"],
  break: ["2026-05-03", "2026-05-04", "2026-05-05"],
  makeup: ["2026-05-09"],
})
festival("端午节", {
  holiday: ["2026-06-19"],
  break: ["2026-06-20", "2026-06-21"],
})
festival("中秋节", {
  holiday: ["2026-09-25"],
  break: ["2026-09-26", "2026-09-27"],
})
festival("国庆节", {
  holiday: ["2026-10-01", "2026-10-02", "2026-10-03"],
  break: ["2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07"],
  makeup: ["2026-09-20", "2026-10-10"],
})

// 国办发明电〔2026〕10号 https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
festival("元旦", {
  holiday: ["2027-01-01"],
  break: ["2027-01-02", "2027-01-03"],
})
festival("春节", {
  holiday: ["2027-02-05", "2027-02-06", "2027-02-07", "2027-02-08"],
  break: ["2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12", "2027-02-13"],
  makeup: ["2027-01-31", "2027-02-14"],
})
festival("清明节", {
  holiday: ["2027-04-05"],
  break: ["2027-04-03", "2027-04-04"],
})
festival("劳动节", {
  holiday: ["2027-05-01", "2027-05-02"],
  break: ["2027-05-03", "2027-05-04", "2027-05-05"],
  makeup: ["2027-05-08"],
})
festival("端午节", {
  holiday: ["2027-06-09"],
})
festival("中秋节", {
  holiday: ["2027-09-15"],
})
festival("国庆节", {
  holiday: ["2027-10-01", "2027-10-02", "2027-10-03"],
  break: ["2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07"],
  makeup: ["2027-09-26", "2027-10-09"],
})

// Keep whole, inclusive school breaks separate so they can span national holidays.
export type ChildHolidayPeriod = Readonly<{
  id: string
  childId: string
  name: string
  startDate: string
  endDate: string
}>

export function createHolidayCalendar(
  childId: string,
  periods: readonly ChildHolidayPeriod[] = [],
) {
  const own = periods.filter((period) => period.childId === childId)
  return (date: string) => ({
    national: nationalDays.get(date) ?? null,
    custom: own.filter((period) => period.startDate <= date && date <= period.endDate),
  })
}
