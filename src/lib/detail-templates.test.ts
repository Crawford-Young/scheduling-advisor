import { describe, expect, it } from 'vitest'
import { DETAIL_TEMPLATES } from './detail-templates'
import { detailBlocksSchema } from './schemas/detail-blocks'

type Draft = Record<string, unknown>

function template(key: string): (typeof DETAIL_TEMPLATES)[number] {
  const t = DETAIL_TEMPLATES.find((x) => x.key === key)
  if (!t) throw new Error(`no template ${key}`)
  return t
}

function build(key: string): Draft[] {
  return template(key).build() as unknown as Draft[]
}

/** Fills every empty user-fill field the way a user would. */
function fill(blocks: Draft[]): Draft[] {
  return blocks.map((b) => {
    if (b.kind === 'note') return { ...b, text: b.text || 'Filled note' }
    if (b.kind === 'link') return { ...b, url: b.url || 'https://example.com/x' }
    if (b.kind === 'checklist') {
      return {
        ...b,
        items: (b.items as Draft[]).map((i) => ({ ...i, text: i.text || 'Filled item' })),
      }
    }
    return b
  })
}

function kinds(blocks: Draft[]): string[] {
  return blocks.map((b) => b.kind as string)
}

describe('DETAIL_TEMPLATES', () => {
  it('lists the four templates, each with a key, label and build function', () => {
    expect(DETAIL_TEMPLATES.map((t) => t.key).sort()).toEqual([
      'appointment',
      'class',
      'errand',
      'meeting',
    ])
    for (const t of DETAIL_TEMPLATES) {
      expect(t.label.length).toBeGreaterThan(0)
      expect(typeof t.build).toBe('function')
    }
    expect(new Set(DETAIL_TEMPLATES.map((t) => t.label)).size).toBe(4)
  })

  it('Meeting is an agenda checklist plus a link', () => {
    const blocks = build('meeting')
    expect(kinds(blocks).sort()).toEqual(['checklist', 'link'])
    expect((blocks.find((b) => b.kind === 'checklist')!.label as string).toLowerCase()).toContain(
      'agenda',
    )
  })

  it('Class is a note plus a link', () => {
    expect(kinds(build('class')).sort()).toEqual(['link', 'note'])
  })

  it('Appointment is a "Bring" checklist plus a note', () => {
    const blocks = build('appointment')
    expect(kinds(blocks).sort()).toEqual(['checklist', 'note'])
    expect(blocks.find((b) => b.kind === 'checklist')!.label).toBe('Bring')
  })

  it('Errand is a single checklist', () => {
    expect(kinds(build('errand'))).toEqual(['checklist'])
  })

  it('returns fresh block and item ids on every call', () => {
    for (const t of DETAIL_TEMPLATES) {
      const ids = (blocks: Draft[]): string[] =>
        blocks.flatMap((b) => [
          b.id as string,
          ...((b.items as Draft[] | undefined) ?? []).map((i) => i.id as string),
        ])
      const a = ids(t.build() as unknown as Draft[])
      const b = ids(t.build() as unknown as Draft[])
      expect(a.length).toBeGreaterThan(0)
      expect(a.filter((id) => b.includes(id))).toEqual([])
      expect(new Set(a).size).toBe(a.length)
    }
  })

  it('passes detailBlocksSchema once the empty user-fill fields are filled', () => {
    for (const t of DETAIL_TEMPLATES) {
      const r = detailBlocksSchema.safeParse(fill(t.build() as unknown as Draft[]))
      expect(r.success, t.key).toBe(true)
    }
  })

  it('seeds every block hidden by default, or shared from the argument (cybond-specs#8)', () => {
    for (const t of DETAIL_TEMPLATES) {
      for (const b of t.build()) expect(b.shared, t.key).toBe(false)
      for (const b of t.build(true)) expect(b.shared, t.key).toBe(true)
      for (const b of t.build(false)) expect(b.shared, t.key).toBe(false)
    }
  })

  it('never ships a non-https url, and never an exercise block', () => {
    for (const t of DETAIL_TEMPLATES) {
      for (const b of t.build() as unknown as Draft[]) {
        expect(b.kind).not.toBe('exercise')
        if (b.kind === 'link')
          expect(b.url === '' || String(b.url).startsWith('https://')).toBe(true)
      }
    }
  })
})
