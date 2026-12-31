import { afterEach, describe, expect, it } from 'vitest'
import { findEventButton, type EventButtonQuery } from './find-event-button'

// Markup as the calendar library draws it, cut down to what the lookup reads.
const HEADER = `
  <div><button aria-pressed="false"><div><span>Fri</span></div> <div>8</div></button>
  <button aria-pressed="false"><div><span>Sat</span></div> <div>9</div></button></div>`

function chip(id: string, title: string, range: string): string {
  return `<button id="${id}"><div>${title}</div><div><span aria-hidden="true">x</span></div><span class="sr-only">, ${range}</span></button>`
}

function week(
  days: readonly [string, string],
  { allDay = ['', ''], markers = '' }: { allDay?: readonly string[]; markers?: string } = {},
): void {
  document.body.innerHTML = `<div data-testid="week-calendar">${HEADER}
    <div><div>All day</div>${allDay.map((c) => `<div>${c}</div>`).join('')}</div>
    <div>${days.map((c) => `<div data-chip-layer="">${c}</div>`).join('')}</div>
    ${markers}</div>`
}

// 2027-01-08 is a Friday.
function at(day: number, hour: number, minute = 0): Date {
  return new Date(2027, 0, day, hour, minute)
}

function found(query: Partial<EventButtonQuery>): string | undefined {
  return findEventButton(document, {
    title: 'Call',
    start: at(8, 14),
    use24h: false,
    ...query,
  })?.id
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('findEventButton in a week or day grid', () => {
  it('takes the chip with the title, on the day, at the start time', () => {
    week([
      chip('am', 'Call', '2:00–3:00 AM') +
        chip('other', 'Call Mom', '2:00–3:00 PM') +
        chip('late', 'Call', '12:00–1:00 PM') +
        chip('yes', 'Call', '2:00–3:00 PM'),
      chip('next-day', 'Call', '2:00–3:00 PM'),
    ])
    expect(found({})).toBe('yes')
    expect(found({ start: at(9, 14) })).toBe('next-day')
    expect(found({ start: at(8, 2) })).toBe('am')
    expect(found({ start: at(8, 12) })).toBe('late')
  })

  it('reads a range that crosses noon, and a 24-hour one', () => {
    week([chip('noon', 'Call', '11:05 AM–1:00 PM'), ''])
    expect(found({ start: at(8, 11, 5) })).toBe('noon')
    week([chip('h24', 'Call', '14:00–15:00'), ''])
    expect(found({ use24h: true })).toBe('h24')
    expect(found({ use24h: true, start: at(8, 4) })).toBeUndefined()
  })

  it('takes a chip that fills the day from midnight, which shows no range', () => {
    week([chip('full', 'Call', 'continues all day'), chip('next', 'Call', 'continues all day')])
    expect(found({ start: at(8, 0) })).toBe('full')
    expect(found({ start: at(8, 0), use24h: true })).toBe('full')
    expect(found({ start: at(8, 14) })).toBeUndefined()
    week([chip('fixed', 'Call', 'continues all day, locked'), ''])
    expect(found({ start: at(8, 0) })).toBe('fixed')
  })

  it('takes an all-day entry by its title, in that day’s column', () => {
    week(['', ''], {
      allDay: ['<button id="a">Call</button>', '<button id="b">Call</button>'],
    })
    expect(found({ start: at(9, 0) })).toBe('b')
  })

  it('takes the hidden-hours button on that day and side of the edge', () => {
    const marker = (id: string, text: string): string =>
      `<button id="${id}"><span>1</span> while asleep<span> ${text}</span></button>`
    week(['', ''], {
      markers:
        marker('early', 'before 9am on Friday 8') +
        marker('late', 'after 5pm on Friday 8') +
        marker('sat', 'before 12pm on Saturday 9'),
    })
    expect(found({ start: at(8, 6) })).toBe('early')
    expect(found({ start: at(8, 17) })).toBe('late')
    expect(found({ start: at(9, 11) })).toBe('sat')
    expect(found({ start: at(8, 12) })).toBeUndefined()
    week(['', ''], { markers: marker('h24', 'after 17:00 on Friday 8') })
    expect(found({ start: at(8, 18), use24h: true })).toBe('h24')
  })

  it('finds nothing for a day that is not shown', () => {
    week([chip('yes', 'Call', '2:00–3:00 PM'), ''])
    expect(found({ start: at(15, 14) })).toBeUndefined()
  })
})

describe('findEventButton in the month grid', () => {
  function month(pills: string): void {
    document.body.innerHTML = `<div data-testid="month-calendar">
      <div role="gridcell"><button aria-label="Friday, January 8">8</button>${pills}</div></div>`
  }

  const pill = (id: string, time: string, title: string): string =>
    `<button id="${id}"><span>${time ? `<span>${time} </span>` : ''}${title}</span></button>`

  it('takes the pill in that day’s cell by time and title', () => {
    month(pill('am', '2am', 'Call') + pill('yes', '2pm', 'Call') + pill('half', '2:30pm', 'Call'))
    expect(found({})).toBe('yes')
    expect(found({ start: at(8, 14, 30) })).toBe('half')
    expect(found({ start: at(9, 14) })).toBeUndefined()
  })

  it('reads 24-hour pills and all-day ones', () => {
    month(pill('h24', '14:00', 'Call'))
    expect(found({ use24h: true })).toBe('h24')
    month(pill('all', '', 'Call'))
    expect(found({ start: at(8, 0) })).toBe('all')
  })
})
