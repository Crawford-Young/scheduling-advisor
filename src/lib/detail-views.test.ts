import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { buildDetailViews, safeHttpsHref, toDetailViews } from './detail-views'

const PLAN = {
  routes: [
    {
      id: 'r',
      name: 'Main',
      items: [{ id: 'i', name: 'Squat', dose: { kind: 'duration', minutes: 1 }, cues: [] }],
    },
  ],
}

const BLOCKS = [
  { id: 'n', kind: 'note', text: 'Line one\nLine two' },
  { id: 'e', kind: 'exercise', plan: PLAN },
  {
    id: 'c',
    kind: 'checklist',
    label: 'Bring',
    items: [
      { id: 'c1', text: 'Towel', done: true },
      { id: 'c2', text: 'Water', done: false },
    ],
  },
  { id: 'l', kind: 'link', label: 'Join', url: 'https://meet.example.com/abc' },
] as unknown as DetailBlock[]

describe('toDetailViews', () => {
  it('keeps note, checklist and link blocks in order and leaves the exercise to the session block', () => {
    expect(toDetailViews(BLOCKS)).toEqual([
      { id: 'n', kind: 'note', text: 'Line one\nLine two' },
      {
        id: 'c',
        kind: 'checklist',
        label: 'Bring',
        items: [
          { id: 'c1', text: 'Towel', done: true },
          { id: 'c2', text: 'Water', done: false },
        ],
      },
      { id: 'l', kind: 'link', label: 'Join', url: 'https://meet.example.com/abc' },
    ])
  })

  it('builds each view field by field, so a stray key on a row never rides along', () => {
    const sneaky = [
      { id: 'n', kind: 'note', text: 'Hi', secret: 's' },
      {
        id: 'c',
        kind: 'checklist',
        label: 'L',
        items: [{ id: 'i', text: 't', done: false, x: 1 }],
      },
      { id: 'l', kind: 'link', label: 'L', url: 'https://a.example', y: 2 },
    ] as unknown as DetailBlock[]
    const views = toDetailViews(sneaky)
    expect(Object.keys(views[0]!)).toEqual(['id', 'kind', 'text'])
    expect(Object.keys(views[1]!)).toEqual(['id', 'kind', 'label', 'items'])
    expect(Object.keys((views[1] as unknown as { items: object[] }).items[0]!)).toEqual([
      'id',
      'text',
      'done',
    ])
    expect(Object.keys(views[2]!)).toEqual(['id', 'kind', 'label', 'url'])
  })
})

describe('buildDetailViews', () => {
  it('keys views by event id and omits events with nothing to show', () => {
    const exerciseOnly = [{ id: 'e', kind: 'exercise', plan: PLAN }] as unknown as DetailBlock[]
    expect(
      buildDetailViews([
        { id: 'a', details: BLOCKS },
        { id: 'b', details: [] },
        { id: 'c', details: exerciseOnly },
      ]),
    ).toEqual({ a: toDetailViews(BLOCKS) })
  })
})

describe('safeHttpsHref', () => {
  it('returns the url only when it parses with the https: protocol', () => {
    expect(safeHttpsHref('https://example.com/a?b=c')).toBe('https://example.com/a?b=c')
    expect(safeHttpsHref('http://example.com')).toBeNull()
    expect(safeHttpsHref('javascript:alert(1)')).toBeNull()
    expect(safeHttpsHref('not a url')).toBeNull()
    expect(safeHttpsHref('')).toBeNull()
  })
})
