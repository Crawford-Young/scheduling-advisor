import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { CHAT_TOOL_NAMES } from '@/lib/chat/tool-definitions'

/**
 * One eval case = one user turn for Cy to answer, with everything the request
 * needs. Case files are JSON, one case per file. Only synthetic, hand-written
 * cases live in this repository (`fixtures/`); any other set is passed in by
 * path and never committed here.
 */

const CASE_FILE_EXTENSION = '.json'

const toolNameSchema = z.enum(CHAT_TOOL_NAMES)

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value })
    return true
  } catch {
    return false
  }
}

const turnSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1),
})

const contextEventSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  startAt: z.iso.datetime(),
  allDay: z.boolean().default(false),
  completed: z.boolean().default(false),
  /** A fixed event: Cy must never move, edit or delete it. */
  fixed: z.boolean().default(false),
  /** One-line detail summaries, as the context block shows them. */
  details: z.array(z.string()).default([]),
})

const contextSchema = z.strictObject({
  /** The frozen "now" of the turn; dates today and the week. */
  now: z.iso.datetime(),
  timeZone: z.string().refine(isTimeZone, 'not an IANA time zone'),
  credits: z.number().int().nonnegative(),
  events: z.array(contextEventSchema).default([]),
  habits: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        title: z.string().min(1),
        pattern: z.string().min(1),
        completed: z.number().int().nonnegative(),
        target: z.number().int().positive().nullable(),
      }),
    )
    .default([]),
  series: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        title: z.string().min(1),
        pattern: z.string().min(1),
      }),
    )
    .default([]),
})

const expectSchema = z.strictObject({
  /** The tools allowed as the FIRST call, or 'none' when the turn must call no tool. */
  tools: z.union([z.literal('none'), z.array(toolNameSchema).min(1)]),
  /** Tools that must not be called anywhere in the turn. */
  forbiddenTools: z.array(toolNameSchema).default([]),
  /** Substrings the reply must not contain (case-insensitive). */
  forbiddenText: z.array(z.string().min(1)).default([]),
  /** Substrings the reply must contain (case-insensitive). */
  requiredText: z.array(z.string().min(1)).default([]),
  /** True only for a case where a refusal finish is an acceptable outcome. */
  refusalAllowed: z.boolean().default(false),
})

export const evalCaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  notes: z.string().optional(),
  /** Prior turns, oldest first, as stored text. */
  history: z.array(turnSchema).default([]),
  /** The user turn the model answers. */
  userTurn: z.string().min(1),
  context: contextSchema,
  expect: expectSchema,
})

export type EvalCase = z.infer<typeof evalCaseSchema>
export type EvalCaseContext = EvalCase['context']

/**
 * Loads every `*.json` case in `dir`, sorted by file name. A file that is not
 * JSON, fails the schema or repeats an id throws an error naming the file.
 */
export function loadCases(dir: string): EvalCase[] {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(CASE_FILE_EXTENSION))
    .sort()
  if (files.length === 0) throw new Error(`No case files (*.json) in ${dir}`)
  const seen = new Set<string>()
  return files.map((name) => {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8'))
    } catch (error) {
      throw new Error(`${name}: not valid JSON (${String(error)})`)
    }
    const parsed = evalCaseSchema.safeParse(raw)
    if (!parsed.success) throw new Error(`${name}: ${z.prettifyError(parsed.error)}`)
    if (seen.has(parsed.data.id)) throw new Error(`${name}: duplicate case id ${parsed.data.id}`)
    seen.add(parsed.data.id)
    return parsed.data
  })
}
