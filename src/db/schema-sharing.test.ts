import { calendarPrefs, eventSeries, events } from '@/db/schema'

// cybond-specs#8 (migration 0030): per-detail visibility columns, all hidden by default.

it('events and eventSeries carry locationVisible and descriptionVisible, NOT NULL default false', () => {
  for (const table of [events, eventSeries]) {
    expect(table.locationVisible.notNull).toBe(true)
    expect(table.locationVisible.default).toBe(false)
    expect(table.descriptionVisible.notNull).toBe(true)
    expect(table.descriptionVisible.default).toBe(false)
  }
})

it('calendarPrefs carries shareDetailsByDefault, NOT NULL default false', () => {
  expect(calendarPrefs.shareDetailsByDefault.notNull).toBe(true)
  expect(calendarPrefs.shareDetailsByDefault.default).toBe(false)
})

it('calendarPrefs carries a nullable timestamptz sharingSetupAt with no default', () => {
  expect(calendarPrefs.sharingSetupAt.notNull).toBe(false)
  expect(calendarPrefs.sharingSetupAt.hasDefault).toBe(false)
  expect(calendarPrefs.sharingSetupAt.getSQLType()).toBe('timestamp with time zone')
})
