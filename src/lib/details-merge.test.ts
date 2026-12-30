import { describe, expect, it } from 'vitest'

import { detailsBase, keptBeside, mergeDetails, mergeSeriesDetails } from '@/lib/details-merge'
import { MAX_DETAIL_BLOCKS, type DetailBlock } from '@/lib/schemas/detail-blocks'

const note = (id: string, text: string, shared = false): DetailBlock => ({
  id,
  kind: 'note',
  text,
  shared,
})

const X = note('x', 'x one')
const Y = note('y', 'y one')
const OPENED = [X, Y]
const SQUAT = { id: 'i', name: 'Squat', dose: { kind: 'duration' as const, minutes: 1 }, cues: [] }
const plan = (id: string): DetailBlock => ({
  id,
  kind: 'exercise',
  plan: { routes: [{ id: 'r', name: 'Main', items: [SQUAT] }] },
  shared: false,
})
const base = (typed: readonly DetailBlock[]) => detailsBase(typed, OPENED)

describe('detailsBase', () => {
  it('names the ids the form opened with and those whose content changed', () => {
    const typed = [note('x', 'x two'), Y, note('z', 'new')]

    expect(base(typed)).toEqual({ opened: ['x', 'y'], edited: ['x'] })
  })

  it('does not count a Shared switch as content', () => {
    expect(base([note('x', 'x one', true), Y]).edited).toEqual([])
  })
})

describe('mergeDetails', () => {
  const merged = (
    typed: readonly DetailBlock[],
    stored: readonly DetailBlock[],
    switched?: readonly string[],
  ) => mergeDetails(typed, stored, base(typed), switched)

  it('keeps an untouched block as stored and an edited one as sent', () => {
    expect(merged([X, note('y', 'y two')], [note('x', 'x two'), Y])).toEqual([
      note('x', 'x two'),
      note('y', 'y two'),
    ])
  })

  it('keeps the stored Shared of an untouched block, and the one switched here', () => {
    const typed = [note('x', 'x one', true), Y]
    const stored = [note('x', 'x two'), note('y', 'y one', true)]

    expect(merged(typed, stored, ['x'])).toEqual([
      note('x', 'x two', true),
      note('y', 'y one', true),
    ])
  })

  it('adds what was added here or elsewhere and leaves out what either removed', () => {
    const typed = [Y, note('mine', 'mine')]

    expect(merged(typed, [X, note('theirs', 'theirs')])).toEqual([
      note('mine', 'mine'),
      note('theirs', 'theirs'),
    ])
  })

  it.each([
    [false, false],
    [true, true],
  ])('brings an edited block removed elsewhere back, switched on here: %s', (on, shared) => {
    const typed = [note('x', 'x two', true), Y]

    expect(merged(typed, [Y], on ? ['x'] : [])).toEqual([note('x', 'x two', shared), Y])
  })

  it('answers null when both together are over a limit', () => {
    const theirs = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, at) => note(`t${at}`, 'theirs'))

    expect(merged([...OPENED, note('mine', 'mine')], theirs)).toBeNull()
  })
})

describe('mergeSeriesDetails', () => {
  const run = (
    typed: readonly DetailBlock[],
    session: readonly DetailBlock[],
    series: readonly DetailBlock[],
  ) => mergeSeriesDetails(typed, session, series, base(typed), [])

  it('keeps a block the session alone lost as the series has it', () => {
    expect(run([X, note('y', 'y two')], [Y], OPENED)).toEqual({
      details: [X, note('y', 'y two')],
      sharedChanged: [],
    })
  })

  it('brings a block the form never showed private unless the series has it shared', () => {
    const alone = note('alone', 'one session', true)
    const all = note('all', 'every session', true)

    expect(run([X, note('y', 'y two')], [...OPENED, alone, all], [...OPENED, all])).toEqual({
      details: [X, note('y', 'y two'), note('alone', 'one session'), all],
      sharedChanged: ['alone'],
    })
  })

  it('keeps a block the form never showed for the series alone', () => {
    const later = note('later', 'added to the series', true)

    expect(run([X], OPENED, [...OPENED, later])).toEqual({
      details: [X],
      sharedChanged: [],
      seriesOnly: [later],
    })
  })

  it('removes from the series a block the form showed and the person removed', () => {
    expect(run([X], OPENED, OPENED)).toEqual({ details: [X], sharedChanged: [] })
  })

  it('leaves the series’ exercise block to the plan’s own rule', () => {
    expect(run([...OPENED, plan('mine')], OPENED, [...OPENED, plan('theirs')])).toEqual({
      details: [...OPENED, plan('mine')],
      sharedChanged: [],
    })
  })

  it('leaves out the series’ own blocks when they would not fit beside the list', () => {
    const full = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, at) => note(`m${at}`, 'mine'))

    expect(run(full, [], [note('later', 'added to the series')])).toEqual({
      details: full,
      sharedChanged: [],
    })
  })

  it('answers null when the lists do not fit together', () => {
    const theirs = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, at) => note(`t${at}`, 'theirs'))

    expect(run([...OPENED, note('mine', 'mine')], theirs, [])).toBeNull()
  })
})

describe('keptBeside', () => {
  const later = note('later', 'added to the series')

  it('answers the extra blocks while they fit beside the list', () => {
    expect(keptBeside(OPENED, [later])).toEqual([later])
  })

  it('answers none once both together are over a limit', () => {
    const full = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, at) => note(`m${at}`, 'mine'))

    expect(keptBeside(full, [later])).toEqual([])
  })
})
