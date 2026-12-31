import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import {
  heldBeside,
  isStricter,
  keepHandCuts,
  loosensSharing,
  openedParts,
  sharingCut,
  showsDetails,
  stricterOf,
  type Sharing,
} from './sharing-strictness'

// Sharing changes reach a series' sessions: this module says which of two
// levels is the stricter, what a save made stricter, and what a session set
// stricter by hand keeps.

/** Loosest first, so a level's index is its strictness. */
const LEVELS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']
const PAIRS = LEVELS.flatMap((a, i) => LEVELS.map((b, j) => ({ a, b, i, j })))
const ON_OFF = [true, false]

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

describe('showsDetails', () => {
  it('is true for the levels that show another person more than a time', () => {
    expect(LEVELS.filter(showsDetails)).toEqual(['public', 'friends'])
  })
})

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

describe('keepHandCuts', () => {
  /** Each row's level against the series' old one, for every level the series gets. */
  const LEVEL_CASES = LEVELS.flatMap((old, o) =>
    LEVELS.flatMap((own, i) =>
      LEVELS.map((next, j) => ({ old, own, next, kept: LEVELS[i > o ? Math.max(i, j) : j]! })),
    ),
  )

  it.each(LEVEL_CASES)(
    'a $own session of a series going from $old to $next is $kept',
    ({ old, own, next, kept }) => {
      const result = keepHandCuts(
        sharing({ visibility: own }),
        sharing({ visibility: old }),
        sharing({ visibility: next }),
      )

      expect(result).toEqual(sharing({ visibility: kept }))
    },
  )

  const FLAG_CASES = ON_OFF.flatMap((own) =>
    ON_OFF.flatMap((old) =>
      // Off by hand (the series had it on) stays off; else the row takes the plan's.
      ON_OFF.map((next) => ({ own, old, next, kept: old && !own ? false : next })),
    ),
  )

  it.each(FLAG_CASES)(
    'a share $own on the session, $old on the series before and $next now, is $kept',
    ({ own, old, next, kept }) => {
      // The other share is on throughout, so each is read on its own.
      expect(
        keepHandCuts(
          sharing({ locationVisible: own }),
          sharing({ locationVisible: old }),
          sharing({ locationVisible: next }),
        ),
      ).toEqual(sharing({ locationVisible: kept }))
      expect(
        keepHandCuts(
          sharing({ descriptionVisible: own }),
          sharing({ descriptionVisible: old }),
          sharing({ descriptionVisible: next }),
        ),
      ).toEqual(sharing({ descriptionVisible: kept }))
    },
  )

  it.each(FLAG_CASES)(
    'a block shared: $own on the session, $old on the series before and $next now, is $kept',
    ({ own, old, next, kept }) => {
      const result = keepHandCuts(
        sharing({ details: [note('n2', true), note('n1', own)] }),
        sharing({ details: [note('n1', old), note('n2', true)] }),
        sharing({ details: [note('n1', next), note('n2', true)] }),
      )

      expect(result.details).toEqual([note('n1', kept), note('n2', true)])
    },
  )

  it('leaves out a block only the session has, and takes one only the plan has as planned', () => {
    const result = keepHandCuts(
      sharing({ details: [note('own', false), note('n1', false)] }),
      sharing({ details: [note('n1', true)] }),
      sharing({ details: [note('new', true), note('n1', true)] }),
    )

    expect(result.details).toEqual([note('new', true), note('n1', false)])
  })

  it.each(ON_OFF)('a block %s on the session stays so when the series did not have it', (own) => {
    const result = keepHandCuts(
      sharing({ details: [note('n1', own)] }),
      sharing({ details: [] }),
      sharing({ details: [note('n1', true)] }),
    )

    expect(result.details).toEqual([note('n1', own)])
  })

  it('takes a block as planned when the session no longer has it', () => {
    const result = keepHandCuts(sharing({ details: [] }), sharing(), sharing())

    expect(result.details).toEqual([note('n1', true), note('n2', true)])
  })

  it('keeps the planned text and everything else the planned row holds', () => {
    const planned = {
      ...sharing({ details: [{ ...note('n1', true), text: 'New text' } as DetailBlock] }),
      title: 'Evening walk',
      remindMinutesBefore: 10,
    }
    const row = sharing({ visibility: 'private', details: [note('n1', false)] })

    expect(keepHandCuts(row, sharing(), planned)).toEqual({
      ...planned,
      visibility: 'private',
      details: [{ ...note('n1', false), text: 'New text' }],
    })
  })
})

describe('loosensSharing', () => {
  it.each(PAIRS)('from $a to $b', ({ a, b, i, j }) => {
    expect(loosensSharing(sharing({ visibility: a }), { visibility: b })).toBe(j < i)
  })

  it.each(ON_OFF.flatMap((old) => ON_OFF.map((next) => ({ old, next }))))(
    'a share $old before and $next now',
    ({ old, next }) => {
      const loosens = !old && next

      expect(
        loosensSharing(sharing({ locationVisible: old }), { locationVisible: next }),
        'location',
      ).toBe(loosens)
      expect(
        loosensSharing(sharing({ descriptionVisible: old }), { descriptionVisible: next }),
        'description',
      ).toBe(loosens)
      expect(
        loosensSharing(sharing({ details: [note('n1', old)] }), { details: [note('n1', next)] }),
        'block',
      ).toBe(loosens)
    },
  )

  it('is false when the change names no sharing', () => {
    expect(loosensSharing(sharing({ visibility: 'private', locationVisible: false }), {})).toBe(
      false,
    )
  })

  it('is false for a new block or a removed one: no session has it unshared', () => {
    const before = sharing({ details: [note('n1', false)] })

    expect(loosensSharing(before, { details: [note('n1', false), note('new', true)] })).toBe(false)
    expect(loosensSharing(before, { details: [] })).toBe(false)
  })

  it('counts only the blocks the save names as changed, when it names them', () => {
    const before = sharing({ details: [note('n1', false), note('n2', false)] })
    const details = [note('n1', true), note('n2', false)]

    expect(loosensSharing(before, { details, detailsSharedChanged: [] })).toBe(false)
    expect(loosensSharing(before, { details, detailsSharedChanged: ['n2'] })).toBe(false)
    expect(loosensSharing(before, { details, detailsSharedChanged: ['n1'] })).toBe(true)
  })

  it('is true when one part shares more though another shares less', () => {
    expect(
      loosensSharing(sharing({ locationVisible: false }), {
        visibility: 'private',
        locationVisible: true,
      }),
    ).toBe(true)
  })
})

describe('openedParts', () => {
  const before = sharing({
    visibility: 'busy',
    locationVisible: false,
    descriptionVisible: false,
    details: [note('n1', false), note('n2', false), note('n3', true)],
  })

  it('names each part shared more, and no other', () => {
    expect(
      openedParts(before, {
        visibility: 'friends',
        locationVisible: true,
        descriptionVisible: true,
        details: [note('n1', true), note('n2', false), note('n3', true), note('new', true)],
      }),
    ).toEqual({
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: true,
      sharedBlockIds: ['n1'],
    })
    expect(openedParts(before, { visibility: 'private', locationVisible: true })).toEqual({
      locationVisible: true,
    })
  })

  it('is null for a change that shares nothing more', () => {
    expect(openedParts(before, { visibility: 'busy', locationVisible: false })).toBeNull()
    expect(openedParts(before, { details: [note('new', true)] })).toBeNull()
  })
})

describe('heldBeside', () => {
  const START = new Date('2026-01-05T10:00:00.000Z')
  const row = { ...sharing({ visibility: 'public' }), startAt: START, title: 'Swim' }

  it.each(PAIRS)('$a beside $b is the stricter', ({ a, b, i, j }) => {
    const beside = new Map([[START.getTime(), [sharing({ visibility: b })]]])

    const [held] = heldBeside([{ ...row, visibility: a }], beside)

    expect(held!.visibility).toBe(LEVELS[Math.max(i, j)])
  })

  it('shares a part, or a block of the same id, only where every one there does', () => {
    const beside = new Map([
      [
        START.getTime(),
        [
          sharing({ visibility: 'public', locationVisible: false }),
          sharing({ visibility: 'public', details: [note('n1', false), note('other', false)] }),
        ],
      ],
    ])

    expect(heldBeside([row], beside)).toEqual([
      {
        ...row,
        locationVisible: false,
        details: [note('n1', false), note('n2', true)],
        madeBesideMoved: true,
      },
    ])
  })

  it('opens nothing that is closed', () => {
    const closed = {
      ...row,
      ...sharing({ visibility: 'private', locationVisible: false, descriptionVisible: false }),
      details: [note('n1', false)],
    }
    const beside = new Map([[START.getTime(), [sharing({ visibility: 'public' })]]])

    expect(heldBeside([closed], beside)).toEqual([{ ...closed, madeBesideMoved: true }])
  })

  it('leaves a session at any other start, or with none beside it, as it is', () => {
    const later = new Map([[START.getTime() + 1, [sharing({ visibility: 'private' })]]])

    expect(heldBeside([row], later)).toEqual([row])
    expect(heldBeside([{ ...row, madeBesideMoved: false }], later)).toEqual([
      { ...row, madeBesideMoved: false },
    ])
    expect(heldBeside([row])).toEqual([row])
  })
})
