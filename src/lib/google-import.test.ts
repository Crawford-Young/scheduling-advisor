import { describe, expect, it } from 'vitest'
import { CYBOND_EVENT_ID_PROPERTY, isCybondInserted } from '@/lib/google-import'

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
