import { z } from 'zod'

// The body `FeedbackWidget` posts to `/api/feedback`. The caps mirror the ones
// `@crawfordyoung/ui/feedback-server` applies after this parse, so a report is
// refused here first, field by field, before anything is sent to GitHub.

export const FEEDBACK_TITLE_MAX = 256
export const FEEDBACK_TEXT_MAX = 20_000
export const FEEDBACK_FIELD_MAX = 8_000
export const FEEDBACK_ENTRIES_MAX = 200
/** Characters of the screenshot data URL. */
export const FEEDBACK_SCREENSHOT_MAX = 8_000_000

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/

const field = z.string().max(FEEDBACK_FIELD_MAX)

const networkEntrySchema = z.object({
  method: field,
  path: field,
  status: z.number().nullable(),
  durationMs: z.number(),
  startedAt: field,
  errorBody: field.optional(),
})

const consoleEntrySchema = z.object({
  level: z.enum(['error', 'warn']),
  message: field,
  at: field,
})

const contextSchema = z.object({
  route: field,
  viewport: z.object({ width: z.number(), height: z.number(), devicePixelRatio: z.number() }),
  userAgent: field,
  buildSha: field.nullable(),
  network: z.array(networkEntrySchema).max(FEEDBACK_ENTRIES_MAX),
  console: z.array(consoleEntrySchema).max(FEEDBACK_ENTRIES_MAX),
})

/** Unknown keys are dropped, never passed on. */
export const feedbackReportSchema = z.object({
  title: z.string().trim().min(1).max(FEEDBACK_TITLE_MAX),
  description: z.string().max(FEEDBACK_TEXT_MAX),
  expectedVsActual: z.string().max(FEEDBACK_TEXT_MAX).optional(),
  screenshot: z.string().max(FEEDBACK_SCREENSHOT_MAX).regex(PNG_DATA_URL).optional(),
  context: contextSchema,
})
