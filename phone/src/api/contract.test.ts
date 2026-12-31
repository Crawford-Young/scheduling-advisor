import type { z } from 'zod'

import type { CardResults, Chat, ChatListItem, StreamLine } from '@/pure/chat-types'
import type {
  EventDetail,
  Friends,
  FriendWeek,
  Habits,
  Profile,
  Schedule,
  SeriesDeletePreview,
} from '@/pure/types'

import {
  acceptFriendResponseSchema,
  declineFriendResponseSchema,
  friendsSchema,
  friendWeekSchema,
  removeFriendResponseSchema,
  createEventResponseSchema,
  deleteEventResponseSchema,
  editEventResponseSchema,
  errorSchema,
  eventDetailSchema,
  habitsSchema,
  profileSchema,
  saveCheckInResponseSchema,
  scheduleSchema,
  seriesDeletePreviewSchema,
  type AcceptFriendResponse,
  type CreateEventResponse,
  type DeclineFriendResponse,
  type RemoveFriendResponse,
  type DeleteEventResponse,
  type EditEventResponse,
  type SaveCheckInResponse,
} from './contract'
import {
  chatSchema,
  chatsSchema,
  chatStreamLineSchema,
  confirmCardsResponseSchema,
  createChatResponseSchema,
} from './chat-contract'
import schema from './schema.json'
import { schemaErrors } from './testing'

// Type level: each reader produces exactly the shared type, optional keys included.
type Shape<T> = T extends object ? { readonly [K in keyof T]: Shape<T[K]> } : T
type Equal<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false
type Reads<S extends z.ZodType, T> = Equal<Shape<z.output<S>>, Shape<T>>

const readersMatchTheTypes: [
  Reads<typeof profileSchema, Profile>,
  Reads<typeof scheduleSchema, Schedule>,
  Reads<typeof eventDetailSchema, EventDetail>,
  Reads<typeof habitsSchema, Habits>,
  Reads<typeof saveCheckInResponseSchema, SaveCheckInResponse>,
  Reads<typeof createEventResponseSchema, CreateEventResponse>,
  Reads<typeof editEventResponseSchema, EditEventResponse>,
  Reads<typeof deleteEventResponseSchema, DeleteEventResponse>,
  Reads<typeof seriesDeletePreviewSchema, SeriesDeletePreview>,
  Reads<typeof friendsSchema, Friends>,
  Reads<typeof friendWeekSchema, FriendWeek>,
  Reads<typeof acceptFriendResponseSchema, AcceptFriendResponse>,
  Reads<typeof declineFriendResponseSchema, DeclineFriendResponse>,
  Reads<typeof removeFriendResponseSchema, RemoveFriendResponse>,
  Reads<typeof chatsSchema, { chats: ChatListItem[] }>,
  Reads<typeof createChatResponseSchema, { chat: ChatListItem }>,
  Reads<typeof chatSchema, Chat>,
  Reads<typeof chatStreamLineSchema, StreamLine>,
  Reads<typeof confirmCardsResponseSchema, CardResults>,
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
]

// Node's own names, declared here so its types don't spread into the app.
declare const __dirname: string
interface Bytes {
  equals(other: Bytes): boolean
}
const { readFileSync } = jest.requireActual<{ readFileSync(file: string): Bytes }>('fs')

const READERS: Readonly<Record<string, z.ZodType>> = {
  Profile: profileSchema,
  Schedule: scheduleSchema,
  Event: eventDetailSchema,
  Habits: habitsSchema,
  SaveCheckInResponse: saveCheckInResponseSchema,
  CreateEventResponse: createEventResponseSchema,
  EditEventResponse: editEventResponseSchema,
  DeleteEventResponse: deleteEventResponseSchema,
  SeriesDeletePreview: seriesDeletePreviewSchema,
  Friends: friendsSchema,
  FriendWeek: friendWeekSchema,
  AcceptFriendResponse: acceptFriendResponseSchema,
  DeclineFriendResponse: declineFriendResponseSchema,
  RemoveFriendResponse: removeFriendResponseSchema,
  Chats: chatsSchema,
  CreateChatResponse: createChatResponseSchema,
  Chat: chatSchema,
  ChatStreamLine: chatStreamLineSchema,
  ConfirmChatCardsResponse: confirmCardsResponseSchema,
  Error: errorSchema,
}

interface Node {
  readonly $ref?: string
  readonly oneOf?: readonly Node[]
  readonly anyOf?: readonly Node[]
  readonly enum?: readonly unknown[]
  readonly const?: unknown
  readonly type?: string | readonly string[]
  readonly properties?: Readonly<Record<string, Node>>
  readonly required?: readonly string[]
  readonly items?: Node | false
  readonly prefixItems?: readonly Node[]
  readonly format?: string
  readonly pattern?: string
  readonly minItems?: number
  readonly minimum?: number
  readonly exclusiveMinimum?: number
}

const defs = schema.$defs as unknown as Readonly<Record<string, Node>>

const STRINGS: Readonly<Record<string, string>> = {
  uuid: '00000000-0000-4000-8000-000000000001',
  'date-time': '2027-01-04T15:30:00.000Z',
  date: '2027-01-04',
  '^#[0-9a-f]{6}$': '#a1b2c3',
}

/**
 * Sample values covering every property, enum value and union member under a
 * schema node: one full base value, then one variation at a time, leaving out
 * each field the schema does not require among them.
 */
function samples(node: Node): unknown[] {
  if (node.$ref) return samples(defs[node.$ref.replace('#/$defs/', '')] as Node)
  const union = node.oneOf ?? node.anyOf
  if (union) return union.flatMap(samples)
  if (node.const !== undefined) return [node.const]
  if (node.enum) return [...node.enum]
  if (Array.isArray(node.type))
    return node.type.flatMap((type: string) => samples({ ...node, type }))
  switch (node.type) {
    case 'null':
      return [null]
    case 'boolean':
      return [true, false]
    case 'string':
      return [STRINGS[node.format ?? node.pattern ?? ''] ?? 'x']
    case 'number':
    case 'integer':
      return [node.minimum ?? (node.exclusiveMinimum ?? 0) + 1]
    case 'array': {
      if (node.prefixItems) return [node.prefixItems.map((item) => samples(item)[0])]
      const length = Math.max(1, node.minItems ?? 0)
      return samples(node.items as Node).map((item) => Array.from({ length }, () => item))
    }
    case 'object': {
      const entries = Object.entries(node.properties ?? {}).map(
        ([key, child]) => [key, samples(child)] as const,
      )
      const base = Object.fromEntries(entries.map(([key, values]) => [key, values[0]]))
      const optional = entries.filter(([key]) => !node.required?.includes(key))
      return [
        base,
        ...optional.map(([left]) =>
          Object.fromEntries(Object.entries(base).filter(([key]) => key !== left)),
        ),
        ...entries.flatMap(([key, values]) =>
          values.slice(1).map((value) => ({ ...base, [key]: value })),
        ),
      ]
    }
    default:
      throw new Error(`The walk does not know this schema: ${JSON.stringify(node)}`)
  }
}

/**
 * The same value with a field nobody knows in every object. A tuple keeps its two numbers:
 * extras go into objects only.
 */
function withExtras(value: unknown): unknown {
  if (Array.isArray(value)) return (value as unknown[]).map(withExtras)
  if (value === null || typeof value !== 'object') return value
  // What a card proposes is the server's own: it goes back whole, whatever is in it.
  const entries = Object.entries(value).map(([key, child]: [string, unknown]) => [
    key,
    key === 'proposal' ? child : withExtras(child),
  ])
  return { ...Object.fromEntries(entries), addedLater: { any: [1] } }
}

const EVENT = {
  id: '00000000-0000-4000-8000-000000000001',
  title: 'Morning stretch',
  endAt: null,
  allDay: false,
  status: 'pending',
  fixed: false,
  tracked: true,
  seriesId: null,
  location: null,
  hasPlan: false,
  checkIn: null,
  color: null,
  colorHex: null,
  startAt: '2027-01-04T15:30:00.000Z',
  description: null,
  plan: null,
}

it('keeps the copy of the schema byte for byte', () => {
  const copy = readFileSync(`${__dirname}/schema.json`)
  const real = readFileSync(`${__dirname}/../../../docs/api/api-v1.schema.json`)
  if (!copy.equals(real)) {
    throw new Error(
      'phone/src/api/schema.json is out of date. From the repo root: ' +
        'cp docs/api/api-v1.schema.json phone/src/api/schema.json',
    )
  }
})

it('has a reader for every answer the schema names', () => {
  expect(readersMatchTheTypes).toHaveLength(19)
  const answered = Object.values(schema.routes).map((route) =>
    route.response.$ref.replace('#/$defs/', ''),
  )
  expect(Object.keys(READERS).sort()).toEqual([...new Set(answered), 'Error'].sort())
})

describe.each(Object.entries(READERS))('%s', (name, reader) => {
  const all = samples({ $ref: `#/$defs/${name}` })

  it('reads every field, enum value and union member of the schema', () => {
    for (const sample of all) {
      expect(schemaErrors(name, sample)).toEqual([])
      // A field the reader did not know would be dropped, and a value refused.
      expect(reader.parse(sample)).toMatchObject(sample as object)
    }
  })

  it('ignores a field it does not know, at any depth', () => {
    for (const sample of all) {
      const extended = reader.parse(withExtras(sample))
      expect(extended).toEqual(reader.parse(sample))
    }
  })
})

it('checks a value against the schema and says what is wrong', () => {
  expect(schemaErrors('Id', 'not-an-id')).not.toEqual([])
  expect(() => schemaErrors('Nothing', 1)).toThrow('Nothing')
})

it('refuses an answer that lacks a required field', () => {
  const { title, ...untitled } = EVENT
  expect(title).toBeDefined()
  expect(eventDetailSchema.safeParse(untitled).success).toBe(false)
})

it('reads a profile that comes without an id, as an older server answers', () => {
  const profile = {
    name: null,
    timeZone: 'America/Chicago',
    massUnit: 'kg',
    distanceUnit: 'km',
    use24h: false,
  }
  expect(profileSchema.parse(profile)).toEqual(profile)
})

describe('the event on an error', () => {
  const error = { code: 'event_changed', message: 'for logs' }

  it('comes with the code', () => {
    expect(errorSchema.parse({ error, event: EVENT })).toEqual({ error, event: EVENT })
  })

  it('never costs the code when it can not be read', () => {
    expect(errorSchema.parse({ error, event: { id: 1 } }).error).toEqual(error)
  })
})
