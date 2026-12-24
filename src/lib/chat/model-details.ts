import { z } from 'zod'
import { dropMarks } from '@/lib/edited-marks'
import { reportMessage } from '@/lib/report-error'
import { parseModelDetailBlocks, type DetailBlock } from '@/lib/schemas/detail-blocks'

// Cy's only way to write detail blocks: every chat tool that takes blocks
// (`details` on the create tools, `addDetails` on updateEvent) runs them
// through here before any action is called. A malformed diagram costs
// only that diagram (reported); anything else invalid fails the whole list, so
// a tool call never writes part of what the model sent.

interface ModelDetailsOk {
  readonly ok: true
  readonly details: DetailBlock[] | undefined
}
interface ModelDetailsError {
  readonly ok: false
  readonly error: string
}
export type ModelDetailsResult = ModelDetailsOk | ModelDetailsError

// A block is hidden from other people unless shared (cybond-specs#8).
const DEFAULT_SHARED = false

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Each block the model left without a `shared` key gets `sharedDefault` (the
 * user's shareDetailsByDefault); a value the model set, valid or not, is left
 * for the strict parse. Never mutates its input.
 */
function withSharedDefault(raw: unknown, sharedDefault: boolean): unknown {
  if (!Array.isArray(raw)) return raw
  return raw.map((block: unknown) =>
    isRecord(block) && !Object.hasOwn(block, 'shared')
      ? { ...block, shared: sharedDefault }
      : block,
  )
}

/**
 * Validates a model-written `details` list; absent stays absent. A block the
 * model did not flag takes `sharedDefault`.
 */
export function cleanModelDetails(
  raw: unknown,
  sharedDefault: boolean = DEFAULT_SHARED,
): ModelDetailsResult {
  if (raw === undefined) return { ok: true, details: undefined }
  const parsed = parseModelDetailBlocks(withSharedDefault(raw, sharedDefault), (path) =>
    reportMessage(`Dropped an invalid diagram from model-written details at ${path}`),
  )
  // A mark says a person set the item: Cy's plan never holds one.
  if (parsed.success) return { ok: true, details: dropMarks(parsed.data) }
  return { ok: false, error: `Invalid details: ${z.prettifyError(parsed.error)}` }
}
