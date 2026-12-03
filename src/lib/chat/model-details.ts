import { z } from 'zod'
import { reportMessage } from '@/lib/report-error'
import { parseModelDetailBlocks, type DetailBlock } from '@/lib/schemas/detail-blocks'

// Cy's only way to write detail blocks: every chat tool that takes blocks
// (`details` on the create tools, `addDetails` on updateEvent) runs them
// through here before any action is called. A malformed diagram costs
// only that diagram (reported); anything else invalid fails the whole list, so
// a tool call never writes part of what the model sent.

export type ModelDetailsResult =
  | { readonly ok: true; readonly details: DetailBlock[] | undefined }
  | { readonly ok: false; readonly error: string }

/** Validates a model-written `details` list; absent stays absent. */
export function cleanModelDetails(raw: unknown): ModelDetailsResult {
  if (raw === undefined) return { ok: true, details: undefined }
  const parsed = parseModelDetailBlocks(raw, (path) =>
    reportMessage(`Dropped an invalid diagram from model-written details at ${path}`),
  )
  if (parsed.success) return { ok: true, details: parsed.data }
  return { ok: false, error: `Invalid details: ${z.prettifyError(parsed.error)}` }
}
