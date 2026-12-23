import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { isStricter, sharingCut, stricterOf, type Sharing } from './sharing-strictness'

// Sharing changes reach a series' sessions: this module says which of two
// levels is the stricter and what a save made stricter.

/** Loosest first, so a level's index is its strictness. */
const LEVELS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']
const PAIRS = LEVELS.flatMap((a, i) => LEVELS.map((b, j) => ({ a, b, i, j })))

function note(id: string, shared: boolean): DetailBlock {
  return { id, kind: 'note', text: `Text ${id}`, shared }
}

function sharing(overrides: Partial<Sharing> = {}): Sharing {
  return {
    visibility: 'friends',
    locationVisible: true,
    descriptionVisible: true,
    details: [note('n1', true), note('n2', true)],
    ...overrides,
  }
}

describe('isStricter and stricterOf', () => {
  it.each(PAIRS)('compares $a with $b', ({ a, b, i, j }) => {
    expect(isStricter(a, b)).toBe(i > j)
    expect(stricterOf(a, b)).toBe(LEVELS[Math.max(i, j)])
  })
})

describe('sharingCut', () => {
  it.each(PAIRS)('from $a to $b names the new level only when it is stricter', ({ a, b, i, j }) => {
    const cut = sharingCut(sharing({ visibility: a }), sharing({ visibility: b }))

    expect(cut).toEqual(
      j > i ? { visibility: b, locationOff: false, descriptionOff: false, blockIds: [] } : null,
    )
  })

  it('names the location and the description each on its own', () => {
    expect(sharingCut(sharing(), sharing({ locationVisible: false }))).toEqual({
      visibility: null,
      locationOff: true,
      descriptionOff: false,
      blockIds: [],
    })
    expect(sharingCut(sharing(), sharing({ descriptionVisible: false }))).toEqual({
      visibility: null,
      locationOff: false,
      descriptionOff: true,
      blockIds: [],
    })
  })

  it('names the blocks switched off, matched by id whatever their order', () => {
    const before = sharing({ details: [note('n1', true), note('n2', true), note('n3', false)] })
    const after = sharing({ details: [note('n3', false), note('n2', false), note('n1', true)] })

    expect(sharingCut(before, after)).toEqual({
      visibility: null,
      locationOff: false,
      descriptionOff: false,
      blockIds: ['n2'],
    })
  })

  it('is null for a save that only shares more, or adds an unshared block', () => {
    const before = sharing({
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: false,
      details: [note('n1', false)],
    })
    const after = sharing({ details: [note('n1', true), note('n2', false)] })

    expect(sharingCut(before, after)).toBeNull()
  })

  it('keeps what got stricter when the same save shares something else', () => {
    const before = sharing({ locationVisible: false })
    const after = sharing({ visibility: 'public', descriptionVisible: false })

    expect(sharingCut(before, after)).toEqual({
      visibility: null,
      locationOff: false,
      descriptionOff: true,
      blockIds: [],
    })
  })
})
