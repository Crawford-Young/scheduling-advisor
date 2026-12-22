import { describe, it, expect } from 'vitest'
import { createTurnRefs } from '@/lib/chat/turn-refs'

const EVENT_A = '0b6e1d2c-3f4a-4b5c-8d6e-7f8091a2b3c4'
const EVENT_B = '1c7f2e3d-4a5b-4c6d-9e7f-8091a2b3c4d5'
const SERIES_A = '2d8a3f4e-5b6c-4d7e-af80-91a2b3c4d5e6'

// cybond-specs#52 lever 6: short refs stand for the ids Cy reads in one turn.
describe('createTurnRefs', () => {
  it('numbers each id the first time it is shown, from 1, and keeps that ref', () => {
    const refs = createTurnRefs()
    expect(refs.events.refFor(EVENT_A)).toBe('e1')
    expect(refs.events.refFor(EVENT_B)).toBe('e2')
    expect(refs.events.refFor(EVENT_A)).toBe('e1')
    expect(refs.series.refFor(SERIES_A)).toBe('s1')
  })

  it('resolves only a ref it gave, exactly as given', () => {
    const refs = createTurnRefs()
    refs.events.refFor(EVENT_A)
    expect(refs.events.idFor('e1')).toBe(EVENT_A)
    for (const unknown of ['e2', 'E1', ' e1', '[e1]', 'e01', EVENT_A, '', '__proto__']) {
      expect(refs.events.idFor(unknown), unknown).toBeUndefined()
    }
  })

  it('keeps events and series apart: a series ref is no event ref', () => {
    const refs = createTurnRefs()
    refs.series.refFor(SERIES_A)
    expect(refs.events.idFor('s1')).toBeUndefined()
    expect(refs.events.refFor(SERIES_A)).toBe('e1')
  })

  it('gives every turn its own table: a ref from one never resolves in another', () => {
    const first = createTurnRefs()
    const second = createTurnRefs()
    expect(first.events.refFor(EVENT_A)).toBe('e1')
    expect(second.events.idFor('e1')).toBeUndefined()
    expect(second.events.refFor(EVENT_B)).toBe('e1')
    expect(first.events.idFor('e1')).toBe(EVENT_A)
  })
})
