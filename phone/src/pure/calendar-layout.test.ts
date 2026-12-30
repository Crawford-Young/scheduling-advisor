import { placeParts, type PlacedPart } from './calendar-layout'
import type { DayPart } from './calendar-parts'
import type { ScheduleEvent } from './types'

const MIN = 24
const TARGET = 48

function part(id: string, startMinute: number, endMinute: number): DayPart {
  return {
    event: { id } as ScheduleEvent,
    date: '2027-01-05',
    startMinute,
    endMinute,
    fromBefore: false,
    toAfter: false,
  }
}

function place(...parts: DayPart[]): Record<string, PlacedPart> {
  return Object.fromEntries(
    placeParts(parts, { minMinutes: MIN, targetMinutes: TARGET }).map((p) => [p.part.event.id, p]),
  )
}

const sides = (p: PlacedPart): number[] => [p.left, p.width].map((n) => Math.round(n * 100) / 100)

describe('columns', () => {
  it('gives an event alone the whole width', () => {
    const { a, b } = place(part('a', 540, 600), part('b', 600, 660))
    expect(sides(a!)).toEqual([0, 1])
    expect(sides(b!)).toEqual([0, 1])
  })

  it('puts events that overlap side by side', () => {
    const { a, b, c } = place(part('a', 540, 660), part('b', 570, 630), part('c', 600, 720))
    expect([a!, b!, c!].map(sides)).toEqual([
      [0, 0.33],
      [0.33, 0.33],
      [0.67, 0.33],
    ])
  })

  it('uses a column again once it is free, and the free room to the right', () => {
    const { a, b, c, d } = place(
      part('a', 540, 720),
      part('b', 540, 600),
      part('c', 540, 570),
      part('d', 610, 700),
    )
    expect(sides(a!)).toEqual([0, 0.33])
    expect(sides(b!)).toEqual([0.33, 0.33])
    expect(sides(c!)).toEqual([0.67, 0.33])
    expect(sides(d!)).toEqual([0.33, 0.67])
  })

  it('starts afresh after a gap', () => {
    const { c } = place(part('a', 540, 600), part('b', 540, 600), part('c', 700, 760))
    expect(sides(c!)).toEqual([0, 1])
  })

  it('counts a very short event by its drawn height', () => {
    const { a, b } = place(part('a', 540, 545), part('b', 550, 600))
    expect([a!.top, a!.bottom]).toEqual([540, 564])
    expect([a!, b!].map(sides)).toEqual([
      [0, 0.5],
      [0.5, 0.5],
    ])
  })

  it('keeps a short event at the end of the day inside it', () => {
    const { a } = place(part('a', 1435, 1440))
    expect([a!.top, a!.bottom]).toEqual([1416, 1440])
  })

  it('never covers one event with another', () => {
    const parts = Array.from({ length: 60 }, (_, i) => {
      const start = (i * 397) % 1400
      return part(String(i), start, Math.min(1440, start + ((i * 53) % 200)))
    }).sort((x, y) => x.startMinute - y.startMinute)
    const placed = Object.values(place(...parts))
    expect(placed).toHaveLength(60)
    for (const [i, x] of placed.entries()) {
      for (const y of placed.slice(i + 1)) {
        const across = x.left + 1e-9 < y.left + y.width && y.left + 1e-9 < x.left + x.width
        const along =
          x.top - x.roomAbove < y.bottom + y.roomBelow &&
          y.top - y.roomAbove < x.bottom + x.roomBelow
        expect({ x: x.part.event.id, y: y.part.event.id, both: across && along }).toMatchObject({
          both: false,
        })
      }
    }
  })
})

describe('room to press', () => {
  const room = (p: PlacedPart): number[] => [p.roomAbove, p.roomBelow]

  it('adds nothing to an event that is tall enough', () => {
    expect(room(place(part('a', 540, 600)).a!)).toEqual([0, 0])
  })

  it('grows a short one both ways when it stands alone', () => {
    expect(room(place(part('a', 540, 564)).a!)).toEqual([12, 12])
  })

  it('grows away from a neighbour that touches it', () => {
    const { b } = place(part('a', 480, 540), part('b', 540, 564))
    expect(room(b!)).toEqual([0, 24])
    const { c } = place(part('c', 540, 564), part('d', 564, 620))
    expect(room(c!)).toEqual([24, 0])
  })

  it('shares the gap between two', () => {
    const { a, b } = place(part('a', 540, 564), part('b', 574, 640))
    expect(room(a!)).toEqual([19, 5])
    expect(room(b!)).toEqual([0, 0])
  })

  it('stays inside the day', () => {
    expect(room(place(part('a', 0, 24)).a!)).toEqual([0, 24])
    expect(room(place(part('a', 1416, 1440)).a!)).toEqual([24, 0])
  })
})
