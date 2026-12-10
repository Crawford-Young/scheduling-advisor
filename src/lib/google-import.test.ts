import { describe, expect, it } from 'vitest'
import {
  CYBOND_EVENT_ID_PROPERTY,
  NO_CYBOND_EVENT,
  hasCybondEventRow,
  isCybondInserted,
} from '@/lib/google-import'

describe('isCybondInserted', () => {
  it('reads the private cybondEventId marker', () => {
    expect(CYBOND_EVENT_ID_PROPERTY).toBe('cybondEventId')
    expect(isCybondInserted({ extendedProperties: { private: { cybondEventId: 'e-1' } } })).toBe(
      true,
    )
  })

  it('is false for an event with no marker', () => {
    expect(isCybondInserted({})).toBe(false)
    expect(isCybondInserted({ extendedProperties: null })).toBe(false)
    expect(isCybondInserted({ extendedProperties: {} })).toBe(false)
    expect(isCybondInserted({ extendedProperties: { private: null } })).toBe(false)
    expect(isCybondInserted({ extendedProperties: { private: { other: 'x' } } })).toBe(false)
  })

  it('is false for an empty marker value', () => {
    expect(isCybondInserted({ extendedProperties: { private: { cybondEventId: '' } } })).toBe(false)
  })

  it('ignores the marker in shared properties: only the private one is Cybond-written', () => {
    expect(isCybondInserted({ extendedProperties: { shared: { cybondEventId: 'e-1' } } })).toBe(
      false,
    )
  })
})

// Ruling on the slice 1 ISSUE (cybond-specs#44): the sync skips only an insert
// whose marker names a real Cybond row. The schedule suggestion card's insert
// carries NO_CYBOND_EVENT ('none'): no Cybond row stands behind it, so it IS imported.
describe('hasCybondEventRow', () => {
  it('is true for a marker naming a Cybond event', () => {
    expect(hasCybondEventRow({ extendedProperties: { private: { cybondEventId: 'e-1' } } })).toBe(
      true,
    )
  })

  it("is false for the 'none' marker: no Cybond row stands behind it", () => {
    const card = { extendedProperties: { private: { cybondEventId: NO_CYBOND_EVENT } } }
    expect(isCybondInserted(card)).toBe(true)
    expect(hasCybondEventRow(card)).toBe(false)
  })

  it('is false with no marker', () => {
    expect(hasCybondEventRow({})).toBe(false)
  })
})
