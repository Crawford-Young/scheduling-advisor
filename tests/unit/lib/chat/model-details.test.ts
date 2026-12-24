import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { reportMessage } from '@/lib/report-error'
import { cleanModelDetails } from '@/lib/chat/model-details'

const NOTE = { id: 'n1', kind: 'note', text: 'Bring water' }

function exercise(diagram: unknown): Record<string, unknown> {
  return {
    id: 'x1',
    kind: 'exercise',
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [
            {
              id: 'sq',
              name: 'Squat',
              dose: { kind: 'duration', minutes: 5 },
              cues: [],
              diagram,
            },
          ],
        },
      ],
    },
  }
}

describe('cleanModelDetails', () => {
  beforeEach(() => vi.clearAllMocks())

  it('passes an absent list through as absent', () => {
    expect(cleanModelDetails(undefined)).toEqual({ ok: true, details: undefined })
  })

  it('returns a valid list, each block hidden when no shared default is given', () => {
    expect(cleanModelDetails([NOTE])).toEqual({ ok: true, details: [{ ...NOTE, shared: false }] })
    expect(reportMessage).not.toHaveBeenCalled()
  })

  describe('shared default (cybond-specs#8)', () => {
    it("gives a block the model left unflagged the user's default", () => {
      expect(cleanModelDetails([NOTE], true)).toEqual({
        ok: true,
        details: [{ ...NOTE, shared: true }],
      })
      expect(cleanModelDetails([NOTE], false)).toEqual({
        ok: true,
        details: [{ ...NOTE, shared: false }],
      })
    })

    it('keeps a shared value the model set, either way', () => {
      const result = cleanModelDetails(
        [
          { ...NOTE, shared: false },
          { ...NOTE, id: 'n2', shared: true },
        ],
        true,
      )
      expect(result.ok && result.details?.map((b) => b.shared)).toEqual([false, true])
      const off = cleanModelDetails([{ ...NOTE, shared: true }], false)
      expect(off.ok && off.details?.[0]?.shared).toBe(true)
    })

    it('still rejects a non-boolean shared the model set (never overwritten)', () => {
      const result = cleanModelDetails([{ ...NOTE, shared: 'yes' }], true)
      expect(result.ok).toBe(false)
    })

    it('stamps the default on an exercise block while still dropping a bad diagram', () => {
      const result = cleanModelDetails([exercise({ shapes: [{ kind: 'blob' }] })], true)
      expect(result.ok && result.details?.[0]?.shared).toBe(true)
      expect(reportMessage).toHaveBeenCalledTimes(1)
    })

    it('never mutates the input blocks', () => {
      const raw = [{ ...NOTE }]
      cleanModelDetails(raw, true)
      expect(raw).toEqual([NOTE])
    })
  })

  it('drops a mark the model wrote on an item: only the server sets it', () => {
    const item = { id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }
    const block = (written: unknown) => ({
      id: 'x1',
      kind: 'exercise',
      shared: false,
      plan: { routes: [{ id: 'main', name: 'Main', items: [written] }] },
    })

    const result = cleanModelDetails([block({ ...item, edited: true })])

    expect(result).toStrictEqual({ ok: true, details: [block(item)] })
  })

  it('drops a malformed diagram, reports its path, and keeps the rest of the list', () => {
    const result = cleanModelDetails([NOTE, exercise({ shapes: [{ kind: 'blob' }] })])

    expect(result.ok).toBe(true)
    const details = result.ok ? result.details : undefined
    expect(details).toHaveLength(2)
    expect(details?.[1]).toMatchObject({ kind: 'exercise' })
    expect(JSON.stringify(details)).not.toContain('diagram')
    expect(reportMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(reportMessage).mock.calls[0]![0]).toContain(
      '[1].plan.routes[0].items[0].diagram',
    )
  })

  it.each([
    ['an unknown kind', [{ id: 'z', kind: 'poll' }]],
    ['an extra key', [{ ...NOTE, userId: 'someone-else' }]],
    ['a non-https link', [{ id: 'l', kind: 'link', label: 'x', url: 'javascript:alert(1)' }]],
    ['two exercise blocks', [exercise(undefined), { ...exercise(undefined), id: 'x2' }]],
    ['a non-array', { kind: 'note' }],
  ])('rejects %s with an error message, never a partial list', (_label, raw) => {
    const result = cleanModelDetails(raw)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toMatch(/^Invalid details/)
  })
})
