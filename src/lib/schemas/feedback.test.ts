import { describe, expect, it } from 'vitest'
import {
  FEEDBACK_ENTRIES_MAX,
  FEEDBACK_FIELD_MAX,
  FEEDBACK_SCREENSHOT_MAX,
  FEEDBACK_TEXT_MAX,
  FEEDBACK_TITLE_MAX,
  feedbackReportSchema,
} from '@/lib/schemas/feedback'

const context = {
  route: '/calendar?view=week',
  viewport: { width: 1280, height: 800, devicePixelRatio: 2 },
  userAgent: 'Mozilla/5.0',
  buildSha: null,
  network: [
    {
      method: 'GET',
      path: '/api/health',
      status: 500,
      durationMs: 12,
      startedAt: '2026-12-06T10:00:00.000Z',
      errorBody: 'boom',
    },
    {
      method: 'POST',
      path: '/api/chat',
      status: null,
      durationMs: 3,
      startedAt: '2026-12-06T10:00:01.000Z',
    },
  ],
  console: [{ level: 'warn', message: 'careful', at: '2026-12-06T10:00:02.000Z' }],
}

const valid = { title: 'Chip will not move', description: 'Dragging does nothing.', context }

const PNG = 'data:image/png;base64,iVBORw0KGgo='

describe('feedbackReportSchema', () => {
  it('accepts a minimal report', () => {
    expect(feedbackReportSchema.parse(valid)).toEqual(valid)
  })

  it('accepts the optional fields and a build sha', () => {
    const full = {
      ...valid,
      expectedVsActual: 'Expected a move, got nothing.',
      screenshot: PNG,
      context: { ...context, buildSha: 'abc123' },
    }
    expect(feedbackReportSchema.parse(full)).toEqual(full)
  })

  it('trims the title', () => {
    expect(feedbackReportSchema.parse({ ...valid, title: '  Spaced  ' }).title).toBe('Spaced')
  })

  it('drops unknown fields rather than passing them on', () => {
    const parsed = feedbackReportSchema.parse({ ...valid, email: 'someone@example.com' })
    expect(parsed).not.toHaveProperty('email')
  })

  it.each([
    ['a missing body', null],
    ['a blank title', { ...valid, title: '   ' }],
    ['a title over the cap', { ...valid, title: 'x'.repeat(FEEDBACK_TITLE_MAX + 1) }],
    ['a description over the cap', { ...valid, description: 'x'.repeat(FEEDBACK_TEXT_MAX + 1) }],
    ['a non-PNG screenshot', { ...valid, screenshot: 'data:image/svg+xml;base64,PHN2Zz4=' }],
    ['a screenshot with markup after the data', { ...valid, screenshot: `${PNG}"><img>` }],
    [
      'a screenshot over the cap',
      { ...valid, screenshot: `${PNG}${'A'.repeat(FEEDBACK_SCREENSHOT_MAX)}` },
    ],
    ['a missing context', { title: 'x', description: '' }],
    [
      'a route over the field cap',
      { ...valid, context: { ...context, route: 'x'.repeat(FEEDBACK_FIELD_MAX + 1) } },
    ],
    [
      'a non-finite viewport',
      { ...valid, context: { ...context, viewport: { ...context.viewport, width: Infinity } } },
    ],
    [
      'an unknown console level',
      {
        ...valid,
        context: { ...context, console: [{ level: 'info', message: 'm', at: 't' }] },
      },
    ],
    [
      'too many network entries',
      {
        ...valid,
        context: {
          ...context,
          network: Array.from({ length: FEEDBACK_ENTRIES_MAX + 1 }, () => context.network[1]),
        },
      },
    ],
  ])('rejects %s', (_name, body) => {
    expect(feedbackReportSchema.safeParse(body).success).toBe(false)
  })
})
