import { format, resolveConfig } from 'prettier'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { API_ROUTES } from '@/lib/api-v1/contract'
import { buildApiJsonSchema, nameOf } from '@/lib/api-v1/json-schema'

const SCHEMA_FILE = '../../../../docs/api/api-v1.schema.json'

describe('the /api/v1 JSON Schema', () => {
  // Differs? The contract changed: run `just api-schema` and commit the file.
  it('is the committed file', async () => {
    const options = await resolveConfig(`${process.cwd()}/package.json`)
    const text = await format(JSON.stringify(buildApiJsonSchema()), { ...options, parser: 'json' })
    await expect(text).toMatchFileSnapshot(SCHEMA_FILE)
  })

  it('points every reference at a shape it defines', () => {
    const document = buildApiJsonSchema()
    const refs = [...JSON.stringify(document).matchAll(/"\$ref":"([^"]+)"/g)].map(
      (match) => match[1],
    )
    const defined = Object.keys(document.$defs).map((name) => `#/$defs/${name}`)
    expect(refs.length).toBeGreaterThan(0)
    expect(refs.filter((ref) => ref === undefined || !defined.includes(ref))).toEqual([])
  })

  it('leaves out the marks only the server reads', () => {
    expect(JSON.stringify(buildApiJsonSchema())).not.toContain('"edited"')
  })

  it('is closed for requests and open for answers', () => {
    const { $defs } = buildApiJsonSchema()
    const closed = Object.entries($defs)
      .filter(([, schema]) => JSON.stringify(schema).includes('"additionalProperties":false'))
      .map(([name]) => name)
    expect(closed).toEqual([
      'ScheduleQuery',
      'CreateEventRequest',
      'EditEventRequest',
      'DeleteEventQuery',
      'SaveDayCheckInRequest',
      'SaveSessionCheckInRequest',
      'HabitsQuery',
      'CreateChatRequest',
      'SendChatMessageRequest',
      'ConfirmChatCardsRequest',
      'DeclineChatCardRequest',
      'FriendWeekQuery',
    ])
  })

  it('refuses a route whose schema has no name', () => {
    expect(() => nameOf(z.string())).toThrow('Every request and response needs a name')
  })

  it('lists every route', () => {
    expect(Object.keys(buildApiJsonSchema().routes)).toEqual(Object.keys(API_ROUTES))
  })
})
