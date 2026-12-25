import { asSchema } from 'ai'
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'
import { CHAT_TOOL_DEFINITIONS, CHAT_TOOL_NAMES } from '@/lib/chat/tool-definitions'
import { detailBlockSchema } from '@/lib/schemas/detail-blocks'
import { sessionItemSchema, sessionPlanSchema } from '@/lib/schemas/session-plan'

// The model only reads the tools its mode sends, so a field that leans on
// another tool's text has to lean on a tool that is really there.

interface JsonNode {
  readonly description?: string
  readonly const?: unknown
  readonly required?: readonly string[]
  readonly properties?: Readonly<Record<string, JsonNode>>
  readonly items?: JsonNode
  readonly anyOf?: readonly JsonNode[]
  readonly oneOf?: readonly JsonNode[]
}

interface DetailField {
  readonly tool: string
  readonly path: string
  readonly description: string
}

const DETAIL_FIELDS: readonly string[] = ['details', 'addDetails']

function detailFields(tool: string, node: JsonNode, path: readonly string[] = []): DetailField[] {
  const nested = [node.items, ...(node.anyOf ?? []), ...(node.oneOf ?? [])].flatMap((child) =>
    child ? detailFields(tool, child, path) : [],
  )
  const own = Object.entries(node.properties ?? {}).flatMap(([key, child]) => {
    const here = [...path, key]
    return DETAIL_FIELDS.includes(key)
      ? [{ tool, path: here.join('.'), description: child.description ?? '' }]
      : detailFields(tool, child, here)
  })
  return [...nested, ...own]
}

async function sentSchema(tool: (typeof ADVISOR_TOOL_NAMES)[number]): Promise<JsonNode> {
  return (await asSchema<unknown>(CHAT_TOOL_DEFINITIONS[tool].inputSchema).jsonSchema) as JsonNode
}

/** Whether the text names every key a block of each kind needs, read off the real schema. */
function namesEveryKey(text: string): boolean {
  const { oneOf = [], anyOf = [] } = z.toJSONSchema(detailBlockSchema, {
    io: 'input',
    unrepresentable: 'any',
  }) as JsonNode
  const blocks = [...oneOf, ...anyOf]
  expect(blocks.length).toBeGreaterThan(1)
  return blocks.every((block) => {
    const kind = String(block.properties?.kind?.const)
    const shape = text.split(`${kind} {`)[1]?.split('}')[0] ?? ''
    const words: readonly string[] = shape.match(/\w+/g) ?? []
    const needed = [...(block.required ?? []), ...(block.properties?.items?.items?.required ?? [])]
    return needed.every((key) => words.includes(key))
  })
}

describe('detail block shapes in the tools the advisor sends', () => {
  it('states them once, and points every other detail field at that one', async () => {
    const fields = (
      await Promise.all(ADVISOR_TOOL_NAMES.map(async (t) => detailFields(t, await sentSchema(t))))
    ).flat()
    expect(fields.map(({ tool, path }) => `${tool} ${path}`).sort()).toEqual([
      'proposeAction changes.addDetails',
      'proposeHabit details',
      'updateEvent addDetails',
    ])
    const carriers = fields.filter(({ description }) => namesEveryKey(description))
    expect(carriers).toHaveLength(1)
    const [carrier] = carriers
    for (const field of fields.filter((entry) => entry !== carrier)) {
      expect(field.description, field.tool).toContain(`\`${carrier!.path}\` on ${carrier!.tool}`)
    }
  })

  it('says what a plan holds, and leaves its items to the field that states them', async () => {
    const [carrier] = detailFields('proposeAction', await sentSchema('proposeAction'))
    const plan = carrier!.description.split('`plan`')[1] ?? ''
    const routes = sessionPlanSchema.shape.routes
    for (const key of ['routes', ...Object.keys(routes.element.shape)]) {
      expect(plan).toMatch(new RegExp(`\\b${key}\\b`))
    }
    expect(plan).toContain('`exercises` on proposeHabit')
    const { exercises } = CHAT_TOOL_DEFINITIONS.proposeHabit.inputSchema.shape
    // `edited` is the server's own mark: a caller's counts for nothing, so Cy is not told of it.
    for (const key of Object.keys(sessionItemSchema.omit({ edited: true }).shape)) {
      expect(exercises.unwrap().description).toMatch(new RegExp(`\\b${key}\\b`))
    }
    expect(exercises.unwrap().description).not.toMatch(/\bedited\b/)
  })

  it('offers `shared` where the shapes are stated', async () => {
    const [carrier] = detailFields('proposeAction', await sentSchema('proposeAction'))
    expect(carrier!.description).toContain('`shared`')
  })

  it('never names a tool that is not sent', async () => {
    const sent: readonly string[] = ADVISOR_TOOL_NAMES
    const unsent = CHAT_TOOL_NAMES.filter((tool) => !sent.includes(tool))
    expect(unsent.length).toBeGreaterThan(0)
    for (const tool of ADVISOR_TOOL_NAMES) {
      const text = CHAT_TOOL_DEFINITIONS[tool].description + JSON.stringify(await sentSchema(tool))
      for (const name of unsent) {
        expect(text, `${tool} names ${name}`).not.toMatch(new RegExp(`\\b${name}\\b`))
      }
    }
  })
})
