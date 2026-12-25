import { describe, expect, it } from 'vitest'
import { markEdited } from '@/lib/edited-marks'
import type { ChecklistBlock, DetailBlock, NoteBlock } from '@/lib/schemas/detail-blocks'
import { missingDetails } from './retry-details'

function note(id: string, text: string, shared = false): NoteBlock {
  return { id, kind: 'note', text, shared }
}

function checklist(
  id: string,
  items: readonly (readonly [id: string, text: string, done: boolean])[],
  label = 'Pack',
): ChecklistBlock {
  return {
    id,
    kind: 'checklist',
    label,
    items: items.map(([itemId, text, done]) => ({ id: itemId, text, done })),
    shared: false,
  }
}

function exercise(id: string, partId: string, reps: number): DetailBlock {
  return {
    id,
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: `${partId}-route`,
          name: 'Main',
          items: [
            {
              id: partId,
              name: 'Squat',
              dose: { kind: 'sets', sets: 3, repsMin: reps, repsMax: reps, restSec: 60 },
              cues: ['Slow'],
            },
          ],
        },
      ],
    },
  }
}

describe('missingDetails', () => {
  it('asks for every block when the event has none', () => {
    const requested = [note('a', 'Bring water'), note('b', 'Bring a mat')]
    expect(missingDetails([], requested)).toEqual(requested)
  })

  it('asks for nothing when every block is there, whatever its id or shared flag', () => {
    expect(missingDetails([note('x', 'Bring water', true)], [note('a', 'Bring water')])).toEqual([])
  })

  it('knows a plan saved on a session of a series, whose items carry the edited mark', () => {
    const saved = markEdited([exercise('x', 'p', 5)], [])
    expect(JSON.stringify(saved)).toContain('"edited":true')
    expect(missingDetails(saved, [exercise('a', 'q', 5)])).toEqual([])
    expect(missingDetails(saved, [exercise('a', 'q', 8)])).toHaveLength(1)
  })

  it('knows a plan recorded as saved on the session', () => {
    const saved = [{ ...exercise('x', 'p', 5), ownPlan: true } as DetailBlock]
    expect(missingDetails(saved, [exercise('a', 'q', 5)])).toEqual([])
  })

  it('keeps the requested blocks that are missing, as they were given and in order', () => {
    const requested = [note('a', 'One'), note('b', 'Two'), note('c', 'Three')]
    expect(missingDetails([note('x', 'Two')], requested)).toEqual([requested[0], requested[2]])
  })

  it('counts copies: two asked for with one there leaves one', () => {
    const requested = [note('a', 'Same'), note('b', 'Same')]
    expect(missingDetails([note('x', 'Same')], requested)).toEqual([requested[1]])
  })

  it('reads a checklist as there when only its item ids and ticks differ', () => {
    const existing = [checklist('x', [['i1', 'Shoes', true]])]
    expect(missingDetails(existing, [checklist('a', [['j1', 'Shoes', false]])])).toEqual([])
  })

  it('reads a checklist as missing when an item, the order or the label differs', () => {
    const existing = [
      checklist('x', [
        ['i1', 'Shoes', false],
        ['i2', 'Towel', false],
      ]),
    ]
    const others = [
      checklist('a', [['j1', 'Shoes', false]]),
      checklist('b', [
        ['j1', 'Towel', false],
        ['j2', 'Shoes', false],
      ]),
      checklist(
        'c',
        [
          ['j1', 'Shoes', false],
          ['j2', 'Towel', false],
        ],
        'Wash',
      ),
    ]
    expect(missingDetails(existing, others)).toEqual(others)
  })

  it('ignores the ids inside a session plan, not its doses', () => {
    const existing = [exercise('x', 'squat', 8)]
    expect(missingDetails(existing, [exercise('a', 'item-1', 8)])).toEqual([])
    expect(missingDetails(existing, [exercise('a', 'squat', 10)])).toHaveLength(1)
  })

  it('ignores key order and absent optional keys: jsonb stores neither as written', () => {
    const stored = JSON.parse(
      '{"url":"https://example.test/","kind":"link","label":"Map","shared":false,"id":"x"}',
    ) as DetailBlock
    const link: DetailBlock = {
      id: 'a',
      kind: 'link',
      label: 'Map',
      url: 'https://example.test/',
      shared: false,
    }
    expect(missingDetails([stored], [{ ...link, extra: undefined } as DetailBlock])).toEqual([])
  })

  it('tells kinds with the same text apart', () => {
    const link: DetailBlock = {
      id: 'l',
      kind: 'link',
      label: 'Bring water',
      url: 'https://example.test/',
      shared: false,
    }
    expect(missingDetails([note('x', 'Bring water')], [link])).toEqual([link])
  })

  it('leaves its inputs as they were', () => {
    const existing = Object.freeze([note('x', 'Same')])
    const requested = Object.freeze([note('a', 'Same')])
    missingDetails(existing, requested)
    expect(existing).toHaveLength(1)
    expect(requested).toHaveLength(1)
  })
})
