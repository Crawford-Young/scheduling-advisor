// The contract as one JSON Schema document: every named shape under `$defs`,
// and the routes that use them under `routes`. Written to
// docs/api/api-v1.schema.json by `just api-schema`.
import { z } from 'zod'
import { exerciseDiagramSchema } from '@/lib/schemas/exercise-diagram'
import { checkInActualSchema, checkInResultSchema, doseSchema } from '@/lib/schemas/session-plan'
import {
  API_ERROR_STATUS,
  API_ROUTES,
  API_V1_PATH,
  COMMON_API_ERRORS,
  answeredDateSchema,
  apiErrorCodeSchema,
  apiErrorSchema,
  chatCardSchema,
  chatListItemSchema,
  chatMessageSchema,
  chatSchema,
  chatStreamLineSchema,
  chatsSchema,
  checkInSchema,
  confirmChatCardsRequestSchema,
  confirmChatCardsResponseSchema,
  createChatRequestSchema,
  createChatResponseSchema,
  createEventRequestSchema,
  createEventResponseSchema,
  declineChatCardRequestSchema,
  deleteEventQuerySchema,
  deleteEventResponseSchema,
  editEventRequestSchema,
  editEventResponseSchema,
  eventSchema,
  habitSchema,
  habitsQuerySchema,
  habitsSchema,
  idSchema,
  instantSchema,
  planItemSchema,
  planRouteSchema,
  planSchema,
  profileSchema,
  saveCheckInRequestSchema,
  saveCheckInResponseSchema,
  saveDayCheckInRequestSchema,
  saveSessionCheckInRequestSchema,
  scheduleEventSchema,
  scheduleQuerySchema,
  scheduleSchema,
  sendChatMessageRequestSchema,
  seriesDeletePreviewSchema,
  acceptFriendResponseSchema,
  declineFriendResponseSchema,
  friendBusyEventSchema,
  friendEventSchema,
  friendPublicEventSchema,
  friendRequestSchema,
  friendSchema,
  friendWeekQuerySchema,
  friendWeekSchema,
  friendsSchema,
  removeFriendResponseSchema,
  sharedDetailSchema,
  type ApiRoute,
} from './contract'

const JSON_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema'

const NAMED_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  Error: apiErrorSchema,
  ErrorCode: apiErrorCodeSchema,
  Id: idSchema,
  Instant: instantSchema,
  LocalDate: answeredDateSchema,
  Profile: profileSchema,
  ScheduleQuery: scheduleQuerySchema,
  Schedule: scheduleSchema,
  ScheduleEvent: scheduleEventSchema,
  Event: eventSchema,
  CreateEventRequest: createEventRequestSchema,
  CreateEventResponse: createEventResponseSchema,
  EditEventRequest: editEventRequestSchema,
  EditEventResponse: editEventResponseSchema,
  DeleteEventQuery: deleteEventQuerySchema,
  DeleteEventResponse: deleteEventResponseSchema,
  SeriesDeletePreview: seriesDeletePreviewSchema,
  Plan: planSchema,
  PlanRoute: planRouteSchema,
  PlanItem: planItemSchema,
  Dose: doseSchema,
  Diagram: exerciseDiagramSchema,
  CheckIn: checkInSchema,
  ItemResult: checkInResultSchema,
  ItemActual: checkInActualSchema,
  SaveCheckInRequest: saveCheckInRequestSchema,
  SaveDayCheckInRequest: saveDayCheckInRequestSchema,
  SaveSessionCheckInRequest: saveSessionCheckInRequestSchema,
  SaveCheckInResponse: saveCheckInResponseSchema,
  HabitsQuery: habitsQuerySchema,
  Habits: habitsSchema,
  Habit: habitSchema,
  Chats: chatsSchema,
  ChatListItem: chatListItemSchema,
  CreateChatRequest: createChatRequestSchema,
  CreateChatResponse: createChatResponseSchema,
  Chat: chatSchema,
  ChatMessage: chatMessageSchema,
  SendChatMessageRequest: sendChatMessageRequestSchema,
  ChatStreamLine: chatStreamLineSchema,
  ChatCard: chatCardSchema,
  ConfirmChatCardsRequest: confirmChatCardsRequestSchema,
  ConfirmChatCardsResponse: confirmChatCardsResponseSchema,
  DeclineChatCardRequest: declineChatCardRequestSchema,
  Friends: friendsSchema,
  Friend: friendSchema,
  FriendRequestEntry: friendRequestSchema,
  AcceptFriendResponse: acceptFriendResponseSchema,
  DeclineFriendResponse: declineFriendResponseSchema,
  RemoveFriendResponse: removeFriendResponseSchema,
  FriendWeekQuery: friendWeekQuerySchema,
  FriendWeek: friendWeekSchema,
  FriendEvent: friendEventSchema,
  FriendPublicEvent: friendPublicEventSchema,
  FriendBusyEvent: friendBusyEventSchema,
  SharedDetail: sharedDetailSchema,
}

/** The shapes only a request uses: the server refuses an unknown key in them. */
const REQUEST_NAME = /(Request|Query)$/
/** What each schema says about itself as a document of its own. */
const DOCUMENT_KEYS: readonly string[] = ['$schema', '$id']

const refTo = (name: string): string => `#/$defs/${name}`

/** The name a schema goes by under `$defs`; a route may only use one that has a name. */
export const nameOf = (schema: z.ZodType): string => {
  const named = Object.entries(NAMED_SCHEMAS).find(([, candidate]) => candidate === schema)
  if (named === undefined) throw new Error('Every request and response needs a name')
  return named[0]
}

interface SchemaRef {
  readonly $ref: string
}

const refOf = (schema: z.ZodType): SchemaRef => ({ $ref: refTo(nameOf(schema)) })

function describeRoute(route: ApiRoute): Readonly<Record<string, unknown>> {
  return {
    method: route.method,
    path: `${API_V1_PATH}${route.path}`,
    ...(route.query && { query: refOf(route.query) }),
    ...(route.body && { body: refOf(route.body) }),
    response: refOf(route.response),
    ...(route.stream && { stream: route.stream }),
    errors: [...COMMON_API_ERRORS, ...route.errors],
  }
}

/** Leaves room for new fields: the stored shapes are strict, the answers are not. */
function withOpenObjects(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withOpenObjects)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, held]) => key !== 'additionalProperties' || held !== false)
      .map(([key, held]) => [key, withOpenObjects(held)]),
  )
}

export interface ApiJsonSchema {
  readonly $schema: string
  readonly title: string
  readonly description: string
  readonly errorStatus: Readonly<Record<string, number>>
  readonly routes: Readonly<Record<string, unknown>>
  readonly $defs: Readonly<Record<string, unknown>>
}

/** The whole contract. Rules JSON Schema cannot say are in the descriptions. */
export function buildApiJsonSchema(): ApiJsonSchema {
  const registry = z.registry<{ id: string }>()
  for (const [id, schema] of Object.entries(NAMED_SCHEMAS)) registry.add(schema, { id })
  // `input`: what travels on the wire, before a transform.
  const { schemas } = z.toJSONSchema(registry, { io: 'input', uri: refTo })
  const defs = Object.entries(schemas).map(([name, schema]) => {
    const body = Object.fromEntries(
      Object.entries(schema).filter(([key]) => !DOCUMENT_KEYS.includes(key)),
    )
    return [name, REQUEST_NAME.test(name) ? body : withOpenObjects(body)] as const
  })
  return {
    $schema: JSON_SCHEMA_DIALECT,
    title: 'Cybond API v1',
    description:
      'Generated from src/lib/api-v1/contract.ts by `just api-schema`; do not edit. `routes` lists each route with its schemas; the shapes are under `$defs`. A client ignores a field it does not know in an answer; the server refuses one in a request, at any depth.',
    errorStatus: API_ERROR_STATUS,
    routes: Object.fromEntries(
      Object.entries(API_ROUTES).map(([name, route]) => [name, describeRoute(route)]),
    ),
    $defs: Object.fromEntries(defs),
  }
}
