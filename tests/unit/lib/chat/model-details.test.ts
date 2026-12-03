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

  it('returns a valid list unchanged', () => {
    expect(cleanModelDetails([NOTE])).toEqual({ ok: true, details: [NOTE] })
    expect(reportMessage).not.toHaveBeenCalled()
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
