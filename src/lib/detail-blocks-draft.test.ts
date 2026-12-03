import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { MAX_DETAIL_BLOCKS } from '@/lib/schemas/detail-blocks'
import {
  detailBlockNames,
  dropBlankChecklistItems,
  findDetailsProblem,
  newChecklistBlock,
  newChecklistItem,
  newLinkBlock,
  newNoteBlock,
  sameDetails,
} from './detail-blocks-draft'

const PLAN = {
  routes: [
    {
      id: 'r',
      name: 'Main',
      items: [{ id: 'i', name: 'Squat', dose: { kind: 'duration', minutes: 1 }, cues: [] }],
    },
  ],
} as const

const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Bring water', shared: false }
const LINK: DetailBlock = {
  id: 'l1',
  kind: 'link',
  label: 'Docs',
  url: 'https://example.com',
  shared: false,
}
const CHECKLIST: DetailBlock = {
  id: 'c1',
  kind: 'checklist',
  shared: false,
  label: 'Bring',
  items: [{ id: 'c1-a', text: 'Towel', done: false }],
}
const EXERCISE = { id: 'e1', kind: 'exercise', plan: PLAN } as unknown as DetailBlock

describe('detailBlockNames', () => {
  it('numbers each kind on its own, in list order', () => {
    expect(detailBlockNames([NOTE, LINK, CHECKLIST, { ...LINK, id: 'l2' }, EXERCISE])).toEqual([
      'Note 1',
      'Link 1',
      'Checklist 1',
      'Link 2',
      'Exercise plan',
    ])
  })
})

describe('new block factories', () => {
  it('builds empty drafts with fresh ids on every call', () => {
    const a = newNoteBlock()
    const b = newNoteBlock()
    expect(a).toEqual({ id: expect.any(String), kind: 'note', text: '', shared: false })
    expect(a.id).not.toBe(b.id)
    expect(newLinkBlock()).toEqual({
      id: expect.any(String),
      kind: 'link',
      label: '',
      url: '',
      shared: false,
    })
    const list = newChecklistBlock()
    expect(list).toEqual({
      id: expect.any(String),
      kind: 'checklist',
      label: '',
      items: [{ id: expect.any(String), text: '', done: false }],
      shared: false,
    })
    expect(list.items[0]!.id).not.toBe(list.id)
    expect(newChecklistItem()).toEqual({ id: expect.any(String), text: '', done: false })
  })

  it('seeds shared from the argument (cybond-specs#8: shareDetailsByDefault)', () => {
    expect(newNoteBlock(true).shared).toBe(true)
    expect(newLinkBlock(true).shared).toBe(true)
    expect(newChecklistBlock(true).shared).toBe(true)
    expect(newNoteBlock(false).shared).toBe(false)
  })
})

describe('dropBlankChecklistItems', () => {
  it('drops checklist items whose text is blank or whitespace, keeping order and the rest', () => {
    const checklist: DetailBlock = {
      id: 'c1',
      kind: 'checklist',
      shared: false,
      label: 'Agenda',
      items: [
        { id: 'a', text: '', done: false },
        { id: 'b', text: 'Budget', done: true },
        { id: 'c', text: '   ', done: false },
        { id: 'd', text: 'Hiring', done: false },
      ],
    }
    expect(dropBlankChecklistItems([NOTE, checklist, LINK])).toEqual([
      NOTE,
      {
        ...checklist,
        items: [
          { id: 'b', text: 'Budget', done: true },
          { id: 'd', text: 'Hiring', done: false },
        ],
      },
      LINK,
    ])
  })

  it('leaves a checklist with zero items when every item was blank, so validation names it', () => {
    const blank: DetailBlock = {
      ...CHECKLIST,
      items: [
        { id: 'a', text: '', done: false },
        { id: 'b', text: ' ', done: false },
      ],
    }
    const cleaned = dropBlankChecklistItems([NOTE, blank])
    expect(cleaned).toEqual([NOTE, { ...CHECKLIST, items: [] }])
    expect(findDetailsProblem(cleaned)).toEqual({
      blockId: 'c1',
      text: 'Checklist 1: add at least one item',
    })
  })

  it('does not mutate its input and leaves other kinds untouched', () => {
    const input: DetailBlock[] = [
      { ...CHECKLIST, items: [{ id: 'a', text: '', done: false }] },
      { id: 'n2', kind: 'note', text: '', shared: false },
      EXERCISE,
    ]
    const before = JSON.stringify(input)
    const cleaned = dropBlankChecklistItems(input)
    expect(JSON.stringify(input)).toBe(before)
    expect(cleaned[1]).toBe(input[1])
    expect(cleaned[2]).toBe(input[2])
  })
})

describe('findDetailsProblem', () => {
  it('is null for a valid list, including an empty one', () => {
    expect(findDetailsProblem([])).toBeNull()
    expect(findDetailsProblem([NOTE, LINK, CHECKLIST, EXERCISE])).toBeNull()
  })

  it('names a link without an https address', () => {
    expect(
      findDetailsProblem([
        LINK,
        { id: 'l2', kind: 'link', label: 'Site', url: 'http://x.com', shared: false },
      ]),
    ).toEqual({ blockId: 'l2', text: 'Link 2: enter an https:// address' })
    expect(
      findDetailsProblem([
        { id: 'l1', kind: 'link', label: 'Site', url: 'javascript:alert(1)', shared: false },
      ]),
    ).toEqual({ blockId: 'l1', text: 'Link 1: enter an https:// address' })
  })

  it('names a link whose address is too long', () => {
    const url = `https://example.com/${'a'.repeat(3000)}`
    expect(
      findDetailsProblem([{ id: 'l1', kind: 'link', label: 'Site', url, shared: false }]),
    ).toEqual({
      blockId: 'l1',
      text: 'Link 1: keep the address to 2048 characters or fewer',
    })
  })

  it('names a link or checklist without a label, or with one too long', () => {
    expect(findDetailsProblem([{ ...LINK, label: '' }])).toEqual({
      blockId: 'l1',
      text: 'Link 1: add a label',
    })
    expect(findDetailsProblem([{ ...CHECKLIST, label: 'x'.repeat(101) }])).toEqual({
      blockId: 'c1',
      text: 'Checklist 1: keep the label to 100 characters or fewer',
    })
  })

  it('names an empty or over-long note', () => {
    expect(findDetailsProblem([{ ...NOTE, text: '   ' }])).toEqual({
      blockId: 'n1',
      text: 'Note 1: write some text',
    })
    expect(findDetailsProblem([{ ...NOTE, text: 'x'.repeat(2001) }])).toEqual({
      blockId: 'n1',
      text: 'Note 1: keep it to 2000 characters or fewer',
    })
  })

  it('names a checklist with no items, or an empty or over-long item', () => {
    expect(findDetailsProblem([{ ...CHECKLIST, items: [] }])).toEqual({
      blockId: 'c1',
      text: 'Checklist 1: add at least one item',
    })
    expect(
      findDetailsProblem([
        {
          ...CHECKLIST,
          items: [
            { id: 'a', text: 'Towel', done: false },
            { id: 'b', text: '', done: false },
          ],
        },
      ]),
    ).toEqual({ blockId: 'c1', text: 'Checklist 1: fill in item 2' })
    expect(
      findDetailsProblem([
        { ...CHECKLIST, items: [{ id: 'a', text: 'x'.repeat(501), done: false }] },
      ]),
    ).toEqual({ blockId: 'c1', text: 'Checklist 1: keep item 1 to 500 characters or fewer' })
  })

  it('names a stored exercise plan that no longer validates', () => {
    const broken = { id: 'e1', kind: 'exercise', plan: { routes: [] } } as unknown as DetailBlock
    expect(findDetailsProblem([NOTE, broken])).toEqual({
      blockId: 'e1',
      text: "Exercise plan: this plan can't be saved, remove it",
    })
  })

  it('falls back to a generic line for any other problem with a block', () => {
    const dupItems: DetailBlock = {
      ...CHECKLIST,
      items: [
        { id: 'a', text: 'One', done: false },
        { id: 'a', text: 'Two', done: false },
      ],
    } as DetailBlock
    expect(findDetailsProblem([dupItems])).toEqual({
      blockId: 'c1',
      text: 'Checklist 1: check this block',
    })
    // An extra key (stored data, never the editor) is a block-level issue on every kind.
    for (const [block, name] of [
      [NOTE, 'Note 1'],
      [LINK, 'Link 1'],
      [CHECKLIST, 'Checklist 1'],
    ] as const) {
      expect(findDetailsProblem([{ ...block, extra: true } as unknown as DetailBlock])).toEqual({
        blockId: block.id,
        text: `${name}: check this block`,
      })
    }
  })

  it('reports list-level problems without naming a block', () => {
    const tooMany = Array.from({ length: MAX_DETAIL_BLOCKS + 1 }, (_, i) => ({
      ...NOTE,
      id: `n${i}`,
    }))
    expect(findDetailsProblem(tooMany)).toEqual({
      blockId: null,
      text: `Details: keep it to ${MAX_DETAIL_BLOCKS} blocks or fewer`,
    })
    expect(findDetailsProblem([NOTE, { ...LINK, id: 'n1' }])).toEqual({
      blockId: null,
      text: 'Details: block ids must be unique',
    })
  })
})

describe('sameDetails', () => {
  const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Room 4', shared: false }
  const LIST: DetailBlock = {
    id: 'c1',
    kind: 'checklist',
    shared: false,
    label: 'Bring',
    items: [{ id: 'i1', text: 'Card', done: false }],
  }

  it('is true for structurally equal lists, whatever the key order', () => {
    const reordered = {
      items: [{ done: false, text: 'Card', id: 'i1' }],
      label: 'Bring',
      kind: 'checklist',
      shared: false,
      id: 'c1',
    } as DetailBlock
    expect(sameDetails([NOTE, LIST], [{ ...NOTE }, reordered])).toBe(true)
    expect(sameDetails([], [])).toBe(true)
  })

  it('is false when order, length, a nested value or a key differs', () => {
    expect(sameDetails([NOTE, LIST], [LIST, NOTE])).toBe(false)
    expect(sameDetails([NOTE], [NOTE, LIST])).toBe(false)
    expect(
      sameDetails([LIST], [{ ...LIST, items: [{ id: 'i1', text: 'Card', done: true }] }]),
    ).toBe(false)
    expect(
      sameDetails([NOTE], [{ id: 'n1', kind: 'note', txt: 'Room 4', shared: false } as never]),
    ).toBe(false)
    expect(sameDetails([NOTE], [{ ...NOTE, extra: 1 } as never])).toBe(false)
  })

  it('tells an array from an object and null from an object', () => {
    expect(sameDetails([{ a: [] } as never], [{ a: {} } as never])).toBe(false)
    expect(sameDetails([{ a: null } as never], [{ a: {} } as never])).toBe(false)
  })
})
