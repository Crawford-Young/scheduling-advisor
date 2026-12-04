import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { reportMessage } from '@/lib/report-error'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  MAX_DETAIL_LINES_PER_EVENT,
  MAX_NOTE_SUMMARY_LENGTH,
  summarizeDetailBlock,
  summarizeDetailBlocks,
  summarizeStoredDetails,
} from '@/lib/chat/detail-summary'

const PLAN = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        { id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] },
        { id: 'pu', name: 'Push-up', dose: { kind: 'duration', minutes: 2 }, cues: [] },
      ],
    },
  ],
} as const

const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Bring water', shared: false }
const CHECKLIST: DetailBlock = {
  id: 'c1',
  kind: 'checklist',
  shared: false,
  label: 'Bring',
  items: [
    { id: 'i1', text: 'Passport', done: true },
    { id: 'i2', text: 'Ticket', done: false },
    { id: 'i3', text: 'Charger', done: false },
  ],
}
const LINK: DetailBlock = {
  id: 'l1',
  kind: 'link',
  shared: false,
  label: 'Agenda',
  url: 'https://docs.example.com/agenda?x=1#top',
}
const EXERCISE = { id: 'x1', kind: 'exercise', plan: PLAN } as unknown as DetailBlock

function note(text: string): DetailBlock {
  return { id: 'n', kind: 'note', text, shared: false }
}

describe('summarizeDetailBlock', () => {
  it('summarizes a short note as its text', () => {
    expect(summarizeDetailBlock(NOTE)).toBe('Bring water')
  })

  it('keeps only the first non-blank line of a note and marks the cut', () => {
    expect(summarizeDetailBlock(note('\n  \n  Gate B12  \nThen walk to the lounge'))).toBe(
      'Gate B12 …',
    )
  })

  it('truncates a long first line to the named cap, ellipsis included', () => {
    const summary = summarizeDetailBlock(note('a'.repeat(MAX_NOTE_SUMMARY_LENGTH + 40)))
    expect(summary).toHaveLength(MAX_NOTE_SUMMARY_LENGTH)
    expect(summary.endsWith('…')).toBe(true)
  })

  it('keeps a first line of exactly the cap whole', () => {
    const text = 'b'.repeat(MAX_NOTE_SUMMARY_LENGTH)
    expect(summarizeDetailBlock(note(text))).toBe(text)
  })

  it('reads an unvalidated blank note as an empty line rather than throwing', () => {
    expect(summarizeDetailBlock(note('  \n '))).toBe('')
  })

  it('summarizes a checklist as "label: n of m done"', () => {
    expect(summarizeDetailBlock(CHECKLIST)).toBe('Bring: 1 of 3 done')
  })

  it('summarizes a link as "label (host)", never the full url', () => {
    expect(summarizeDetailBlock(LINK)).toBe('Agenda (docs.example.com)')
  })

  it("summarizes an exercise block with the plan's one-liner", () => {
    expect(summarizeDetailBlock(EXERCISE)).toBe('2 items · Squat, Push-up')
  })
})

describe('summarizeDetailBlocks', () => {
  it('returns one line per block, in order, when under the cap', () => {
    expect(summarizeDetailBlocks([NOTE, CHECKLIST], 3)).toEqual([
      'Bring water',
      'Bring: 1 of 3 done',
    ])
  })

  it('returns no lines for no blocks', () => {
    expect(summarizeDetailBlocks([], 3)).toEqual([])
  })

  it('keeps exactly max lines with no marker when the list fits', () => {
    expect(summarizeDetailBlocks([NOTE, CHECKLIST, LINK], 3)).toHaveLength(3)
  })

  it('shows max lines then "+N more" when truncated', () => {
    expect(summarizeDetailBlocks([NOTE, CHECKLIST, LINK, EXERCISE], 2)).toEqual([
      'Bring water',
      'Bring: 1 of 3 done',
      '+2 more',
    ])
  })

  it('shows only the marker when the budget is zero', () => {
    expect(summarizeDetailBlocks([NOTE, LINK], 0)).toEqual(['+2 more'])
  })
})

describe('summarizeStoredDetails', () => {
  beforeEach(() => vi.clearAllMocks())

  it('summarizes a valid stored list, capped per event', () => {
    const stored = [NOTE, CHECKLIST, LINK, EXERCISE, note('Extra')]
    const lines = summarizeStoredDetails(stored, MAX_DETAIL_LINES_PER_EVENT)
    expect(lines).toHaveLength(MAX_DETAIL_LINES_PER_EVENT + 1)
    expect(lines.at(-1)).toBe(`+${stored.length - MAX_DETAIL_LINES_PER_EVENT} more`)
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it.each([null, undefined])('reads %s as no blocks without reporting', (value) => {
    expect(summarizeStoredDetails(value, 3)).toEqual([])
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('reports an invalid stored list and reads it as no blocks', () => {
    expect(summarizeStoredDetails([{ id: 'x', kind: 'mystery' }], 3)).toEqual([])
    expect(reportMessage).toHaveBeenCalledTimes(1)
  })
})
