import { describe, expect, it } from 'vitest'
import { HEATMAP_DAYS, shiftDate, type DayRating } from './day-rating'
import {
  LIFE_EXPECTANCY_YEARS,
  LIFE_WEEKS_PER_ROW,
  buildLifeInWeeks,
  buildYearHeatmap,
  earlierDaysToRate,
  firstShownDate,
  heatmapDayOn,
  olderRatedDays,
  isoWeekday,
  lifeSummaryText,
  lifeWeekOf,
  mondayOf,
  ratingSummaryText,
  summarizeRatings,
  type RatedDay,
} from './day-rating-views'

const MONDAY = '2026-12-07'
const SUNDAY = '2026-12-13'
const DAYS_PER_WEEK = 7

function rated(date: string, rating: DayRating): RatedDay {
  return { date, rating }
}

describe('isoWeekday and mondayOf (ISO weeks start on Monday)', () => {
  it.each([
    ['2026-12-07', 0],
    ['2026-12-08', 1],
    ['2026-12-13', 6],
    ['2024-02-29', 3],
    ['2023-12-31', 6],
  ])('%s is weekday %i', (date, weekday) => {
    expect(isoWeekday(date)).toBe(weekday)
  })

  it.each([
    ['2026-12-07', '2026-12-07'],
    ['2026-12-13', '2026-12-07'],
    // Across a year boundary: Thursday 1 Jan 2026 sits in the week of 29 Dec 2025.
    ['2026-01-01', '2025-12-29'],
    // Across a leap day.
    ['2024-03-02', '2024-02-26'],
  ])('the Monday of %s is %s', (date, monday) => {
    expect(mondayOf(date)).toBe(monday)
  })
})

describe('summarizeRatings and ratingSummaryText', () => {
  it('counts rated days and averages them', () => {
    const summary = summarizeRatings([
      rated('2026-12-01', 3),
      rated('2026-12-02', 4),
      rated('2026-12-03', 4),
    ])
    expect(summary.ratedDays).toBe(3)
    expect(summary.average).toBeCloseTo(11 / 3)
    expect(ratingSummaryText(summary)).toBe('3 days rated, average 3.7')
  })

  it('reads one day in the singular, with one decimal', () => {
    expect(ratingSummaryText(summarizeRatings([rated('2026-12-01', 4)]))).toBe(
      '1 day rated, average 4.0',
    )
  })

  it('says so plainly when nothing is rated', () => {
    const summary = summarizeRatings([])
    expect(summary).toEqual({ ratedDays: 0, average: null })
    expect(ratingSummaryText(summary)).toBe('No days rated yet')
  })

  it('groups thousands', () => {
    const many = Array.from({ length: 1200 }, (_, i) => rated(shiftDate(MONDAY, -i), 5))
    expect(ratingSummaryText(summarizeRatings(many))).toBe('1,200 days rated, average 5.0')
  })
})

describe('buildYearHeatmap', () => {
  it('is 7 weekday rows (Monday first) of 53 week columns ending with today’s week', () => {
    const map = buildYearHeatmap(SUNDAY, [])
    expect(map.rows).toHaveLength(DAYS_PER_WEEK)
    for (const row of map.rows) expect(row).toHaveLength(53)
    expect(map.from).toBe('2025-12-08')
    expect(map.rows[0]![0]!.date).toBe('2025-12-08')
    expect(map.rows[6]![52]!.date).toBe(SUNDAY)
    // Each row holds one weekday.
    expect(map.rows[2]!.every((cell) => cell === null || isoWeekday(cell.date) === 2)).toBe(true)
  })

  it('stays inside the queried window: never earlier than HEATMAP_DAYS back', () => {
    for (const today of [MONDAY, SUNDAY, '2026-12-10']) {
      const map = buildYearHeatmap(today, [])
      expect(map.from >= shiftDate(today, -(HEATMAP_DAYS - 1))).toBe(true)
      expect(isoWeekday(map.from)).toBe(0)
    }
  })

  it('leaves the days after today empty (null) in the last column', () => {
    const map = buildYearHeatmap(MONDAY, [])
    expect(map.rows[0]![52]!.date).toBe(MONDAY)
    for (let weekday = 1; weekday < DAYS_PER_WEEK; weekday += 1) {
      expect(map.rows[weekday]![52]).toBeNull()
    }
    const days = map.rows.flat().filter((cell) => cell !== null)
    expect(days).toHaveLength(52 * DAYS_PER_WEEK + 1)
  })

  it('places each rating on its day and names every day with its rating', () => {
    const map = buildYearHeatmap(MONDAY, [rated('2026-12-01', 4), rated('2026-01-01', 1)])
    const tuesday = map.rows[1]![51]!
    expect(tuesday).toEqual({
      date: '2026-12-01',
      rating: 4,
      state: 'rated',
      editable: true,
      label: 'Tuesday, December 1, 2026: 4 of 5, Good',
    })
    // New Year's Day sits in the week that began on 29 Dec 2025 (column 3).
    const newYear = map.rows[3]![3]!
    expect(newYear.date).toBe('2026-01-01')
    expect(newYear.rating).toBe(1)
    expect(newYear.editable).toBe(false)
    const unrated = map.rows[0]![52]!
    expect(unrated.rating).toBeNull()
    expect(unrated.label).toBe('Monday, December 7, 2026: not rated yet')
  })

  it('leaves today and yesterday open; an older unrated day is missed', () => {
    const map = buildYearHeatmap(MONDAY, [])
    const today = map.rows[0]![52]!
    const yesterday = map.rows[6]![51]!
    const twoBack = map.rows[5]![51]!
    expect(today.state).toBe('open')
    expect(yesterday).toEqual({
      date: '2026-12-06',
      rating: null,
      state: 'open',
      editable: true,
      label: 'Sunday, December 6, 2026: not rated yet',
    })
    expect(twoBack).toEqual({
      date: '2026-12-05',
      rating: null,
      state: 'missed',
      editable: true,
      label: 'Saturday, December 5, 2026: missed',
    })
  })

  it('leaves the days before sign-up blank (null), never missed', () => {
    const map = buildYearHeatmap(MONDAY, [], '2026-12-02')
    // Rows are weekdays, so the flat cells are not in date order.
    const days = map.rows
      .flat()
      .filter((cell) => cell !== null)
      .sort((a, b) => a.date.localeCompare(b.date))
    expect(days.map((day) => day.date)).toEqual([
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
      MONDAY,
    ])
    expect(days[0]!.state).toBe('missed')
    // Without a sign-up date every day of the year is drawn.
    expect(
      buildYearHeatmap(MONDAY, [], null)
        .rows.flat()
        .filter((cell) => cell !== null),
    ).toHaveLength(52 * DAYS_PER_WEEK + 1)
  })

  it('lets only the days up to 30 back be edited; older ones are view-only', () => {
    const map = buildYearHeatmap(MONDAY, [rated('2026-11-06', 3)])
    const days = map.rows.flat().filter((cell) => cell !== null)
    const byDate = new Map(days.map((day) => [day.date, day]))
    expect(byDate.get('2026-11-07')!.editable).toBe(true)
    expect(byDate.get('2026-11-06')!.editable).toBe(false)
    expect(byDate.get('2026-11-06')!.state).toBe('rated')
    expect(byDate.get('2026-11-05')!.editable).toBe(false)
    expect(byDate.get('2026-11-05')!.state).toBe('missed')
    // Today and the 30 days before it.
    expect(days.filter((day) => day.editable)).toHaveLength(31)
  })

  it('ignores ratings outside the grid and summarises only the ones inside', () => {
    const map = buildYearHeatmap(MONDAY, [
      rated('2025-12-07', 1),
      rated('2025-12-08', 2),
      rated(MONDAY, 4),
      rated('2026-12-08', 5),
    ])
    expect(map.summary).toEqual({ ratedDays: 2, average: 3 })
    expect(map.rows[0]![0]!.rating).toBe(2)
  })

  it('labels a column with its month when it holds that month’s first Monday', () => {
    const map = buildYearHeatmap(MONDAY, [])
    expect(map.months).toHaveLength(53)
    // Column 0 starts Monday 8 Dec 2025: not a month's first Monday.
    expect(map.months[0]).toBeNull()
    // Column 4 starts Monday 5 Jan 2026, across the year boundary.
    expect(map.months[4]).toBe('Jan')
    expect(map.months[52]).toBe('Dec')
    expect(map.months.filter((m) => m !== null)).toHaveLength(12)
  })
})

describe('lifeWeekOf (52 weeks per row, each row a calendar year from 1 January)', () => {
  it.each([
    ['1990-01-01', 0, 0],
    ['1990-01-07', 0, 0],
    ['1990-01-08', 0, 1],
    // 2026-12-07 is day 340 of a common year: week 48.
    ['2026-12-07', 36, 48],
    // The last week absorbs the year's 1 or 2 extra days.
    ['2026-12-24', 36, 51],
    ['2026-12-31', 36, 51],
    // Leap years: 29 Feb is day 59 (week 8); 31 Dec is day 365, still week 51.
    ['2024-02-29', 34, 8],
    ['2024-12-31', 34, 51],
  ])('%s is row %i, week %i for a 1990 birth year', (date, row, week) => {
    expect(lifeWeekOf(date, 1990)).toEqual({ row, week })
  })
})

describe('buildLifeInWeeks', () => {
  const BIRTH_YEAR = 1990
  const EXPECTED_WEEKS = Math.round(LIFE_EXPECTANCY_YEARS * LIFE_WEEKS_PER_ROW)

  it('cites a positive average life expectancy and draws 52 squares a row', () => {
    expect(LIFE_EXPECTANCY_YEARS).toBeGreaterThan(0)
    expect(LIFE_WEEKS_PER_ROW).toBe(52)
  })

  it('runs from 1 January of the birth year to the average life expectancy', () => {
    const life = buildLifeInWeeks(BIRTH_YEAR, MONDAY, [])
    expect(life.totalWeeks).toBe(EXPECTED_WEEKS)
    expect(life.rows).toHaveLength(Math.ceil(EXPECTED_WEEKS / LIFE_WEEKS_PER_ROW))
    expect(life.rows.slice(0, -1).every((row) => row.weeks.length === LIFE_WEEKS_PER_ROW)).toBe(
      true,
    )
    expect(life.rows.at(-1)!.weeks).toHaveLength(
      EXPECTED_WEEKS - (life.rows.length - 1) * LIFE_WEEKS_PER_ROW,
    )
    expect(life.rows.map((row) => row.age)).toEqual(life.rows.map((_, index) => index))
    expect(life.rows[0]!.weeks[0]!.start).toBe('1990-01-01')
    expect(life.rows[0]!.weeks[0]!.end).toBe('1990-01-07')
  })

  it('ends each row’s last week on 31 December, common and leap years alike', () => {
    const life = buildLifeInWeeks(BIRTH_YEAR, MONDAY, [])
    expect(life.rows[36]!.weeks[51]).toMatchObject({ start: '2026-12-24', end: '2026-12-31' })
    expect(life.rows[34]!.weeks[51]).toMatchObject({ start: '2024-12-23', end: '2024-12-31' })
    expect(life.rows[35]!.weeks[0]!.start).toBe('2025-01-01')
  })

  it('marks lived weeks unrated (grey), today’s week lived, later weeks future', () => {
    const life = buildLifeInWeeks(BIRTH_YEAR, MONDAY, [])
    const thisWeek = life.rows[36]!.weeks[48]!
    expect(thisWeek).toMatchObject({ start: '2026-12-03', end: '2026-12-09', state: 'unrated' })
    expect(thisWeek.label).toBe('Week of December 3, 2026: not rated')
    const next = life.rows[36]!.weeks[49]!
    expect(next.state).toBe('future')
    expect(next.label).toBe('Week of December 10, 2026: ahead')
    expect(life.livedWeeks).toBe(36 * LIFE_WEEKS_PER_ROW + 49)
    expect(life.rows[0]!.weeks[0]!.state).toBe('unrated')
  })

  it('colours a week by its average rating, rounded half up to a bucket', () => {
    const life = buildLifeInWeeks(BIRTH_YEAR, MONDAY, [
      rated('2026-11-26', 3),
      rated('2026-11-27', 4),
      rated('2026-12-03', 2),
    ])
    const lastWeek = life.rows[36]!.weeks[47]!
    expect(lastWeek).toMatchObject({ state: 'rated', average: 3.5, bucket: 4 })
    expect(lastWeek.label).toBe('Week of November 26, 2026: average 3.5, Good')
    const thisWeek = life.rows[36]!.weeks[48]!
    expect(thisWeek).toMatchObject({ state: 'rated', average: 2, bucket: 2 })
    expect(thisWeek.label).toBe('Week of December 3, 2026: average 2.0, Hard')
    expect(life.ratedWeeks).toBe(2)
    expect(life.summary).toEqual({ ratedDays: 3, average: 3 })
  })

  it('leaves unrated and future weeks without an average or bucket', () => {
    const life = buildLifeInWeeks(BIRTH_YEAR, MONDAY, [])
    expect(life.rows[10]!.weeks[3]).toMatchObject({ average: null, bucket: null })
    expect(life.rows[70]!.weeks[3]).toMatchObject({ state: 'future', average: null, bucket: null })
  })

  it('ignores ratings before the birth year and after today', () => {
    const life = buildLifeInWeeks(BIRTH_YEAR, MONDAY, [
      rated('1989-12-31', 5),
      rated('2026-12-08', 5),
    ])
    expect(life.ratedWeeks).toBe(0)
    expect(life.summary.ratedDays).toBe(0)
  })

  it('a birth year on the youngest bound still starts on 1 January', () => {
    const life = buildLifeInWeeks(2013, MONDAY, [])
    expect(life.rows[0]!.weeks[0]!.start).toBe('2013-01-01')
    expect(life.livedWeeks).toBe(13 * LIFE_WEEKS_PER_ROW + 49)
  })

  it('outlived the average: the grid grows to hold today’s week, all of it lived', () => {
    const life = buildLifeInWeeks(1910, MONDAY, [rated(MONDAY, 5)])
    const lived = 116 * LIFE_WEEKS_PER_ROW + 49
    expect(life.totalWeeks).toBe(lived)
    expect(life.livedWeeks).toBe(lived)
    expect(life.rows.at(-1)!.weeks.at(-1)).toMatchObject({ start: '2026-12-03', bucket: 5 })
    expect(life.rows.flatMap((row) => row.weeks).some((w) => w.state === 'future')).toBe(false)
  })
})

describe('lifeSummaryText', () => {
  it('reads the current week against the average, then the ratings', () => {
    const life = buildLifeInWeeks(1990, MONDAY, [rated(MONDAY, 4)])
    const expected = Math.round(LIFE_EXPECTANCY_YEARS * LIFE_WEEKS_PER_ROW).toLocaleString('en-US')
    expect(lifeSummaryText(life)).toBe(
      `Week 1,921 of ${expected} in an average life of ${LIFE_EXPECTANCY_YEARS} years. ` +
        '1 day rated, average 4.0.',
    )
  })

  it('past the average, says so without a denominator', () => {
    const life = buildLifeInWeeks(1910, MONDAY, [])
    expect(lifeSummaryText(life)).toBe(
      `Week 6,081, past the average life of ${LIFE_EXPECTANCY_YEARS} years. No days rated yet.`,
    )
  })
})

describe('joined never hides a rating', () => {
  it('starts the grid at the first rating when it is earlier than joined', () => {
    const map = buildYearHeatmap('2026-12-07', [rated('2026-12-01', 4)], '2026-12-02')
    const days = map.rows.flat().filter((cell) => cell !== null)
    expect(days.find((day) => day.date === '2026-12-01')?.rating).toBe(4)
    expect(days.find((day) => day.date === '2026-11-30')).toBeUndefined()
    expect(map.summary).toEqual({ ratedDays: 1, average: 4 })
  })

  it('still blanks days before joined when no rating predates it', () => {
    const map = buildYearHeatmap('2026-12-07', [rated('2026-12-03', 4)], '2026-12-02')
    const dates = map.rows.flat().flatMap((cell) => (cell === null ? [] : [cell.date]))
    expect(dates).not.toContain('2026-12-01')
    expect(dates).toContain('2026-12-02')
  })
})

describe('earlierDaysToRate', () => {
  it('lists every day up to 30 back, rated or not, newest first, never today', () => {
    const map = buildYearHeatmap(MONDAY, [rated('2026-12-05', 3), rated('2026-11-01', 2)])
    const days = earlierDaysToRate(map)
    expect(days).toHaveLength(29)
    expect(days[0]!.date).toBe('2026-12-05')
    expect(days[0]!.rating).toBe(3)
    expect(days[1]!.date).toBe('2026-12-04')
    expect(days[1]!.rating).toBeNull()
    expect(days.at(-1)!.date).toBe('2026-11-07')
    expect(days.map((day) => day.date)).not.toContain(MONDAY)
    expect(days.every((day) => day.editable)).toBe(true)
  })

  it('leaves yesterday to its own card while it is unrated, and lists it once rated', () => {
    const open = earlierDaysToRate(buildYearHeatmap(MONDAY, []))
    expect(open.map((day) => day.date)).not.toContain('2026-12-06')
    const done = earlierDaysToRate(buildYearHeatmap(MONDAY, [rated('2026-12-06', 4)]))
    expect(done[0]).toMatchObject({ date: '2026-12-06', rating: 4 })
    expect(done).toHaveLength(30)
  })

  it('leaves out days before sign-up', () => {
    const map = buildYearHeatmap(MONDAY, [], '2026-12-04')
    expect(earlierDaysToRate(map).map((day) => day.date)).toEqual(['2026-12-05', '2026-12-04'])
  })
})

describe('olderRatedDays', () => {
  it('lists the rated days past the edit window, newest first, and nothing else', () => {
    const map = buildYearHeatmap(MONDAY, [
      rated('2026-12-05', 3),
      rated('2026-11-07', 4),
      rated('2026-11-06', 2),
      rated('2026-03-02', 5),
    ])
    const days = olderRatedDays(map)
    expect(days.map((day) => [day.date, day.rating])).toEqual([
      ['2026-11-06', 2],
      ['2026-03-02', 5],
    ])
    expect(days.every((day) => !day.editable)).toBe(true)
    expect(days[0]!.label).toBe('Friday, November 6, 2026: 2 of 5, Hard')
  })

  it('is empty while every rated day is still editable', () => {
    expect(olderRatedDays(buildYearHeatmap(MONDAY, [rated('2026-12-05', 3)]))).toEqual([])
  })
})

// #239: "Look up a day" reads any drawn day, a 12 px view-only square included.
describe('heatmapDayOn and firstShownDate', () => {
  it('finds a drawn day by its date, view-only and missed included', () => {
    const map = buildYearHeatmap(MONDAY, [rated('2026-03-02', 5)])
    const missed = heatmapDayOn(map, '2026-11-06')!
    expect(missed.editable).toBe(false)
    expect(missed.label).toBe('Friday, November 6, 2026: missed')
    expect(heatmapDayOn(map, '2026-03-02')!.label).toBe('Monday, March 2, 2026: 5 of 5, Great')
    expect(heatmapDayOn(map, MONDAY)!.label).toBe('Monday, December 7, 2026: not rated yet')
  })

  it('finds nothing for a day not drawn: ahead, before the first column, before sign-up', () => {
    const map = buildYearHeatmap(MONDAY, [], '2026-06-01')
    expect(heatmapDayOn(map, '2026-12-08')).toBeNull()
    expect(heatmapDayOn(map, '2026-05-31')).toBeNull()
    expect(heatmapDayOn(buildYearHeatmap(MONDAY, []), shiftDate(MONDAY, -HEATMAP_DAYS))).toBeNull()
    expect(heatmapDayOn(map, 'not a date')).toBeNull()
  })

  it('names the first drawn day: the first column’s Monday, or sign-up', () => {
    const full = buildYearHeatmap(MONDAY, [])
    expect(firstShownDate(full)).toBe(full.from)
    expect(firstShownDate(buildYearHeatmap(MONDAY, [], '2026-06-01'))).toBe('2026-06-01')
    // Someone who signed up today has only today.
    expect(firstShownDate(buildYearHeatmap(MONDAY, [], MONDAY))).toBe(MONDAY)
  })
})
