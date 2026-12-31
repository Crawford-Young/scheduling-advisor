/** Where the app's data comes from: the API, or the made-up week of the demo. */
import type {
  CreateEventResponse,
  DeleteEventResponse,
  EditEventResponse,
  ErrorCode,
  SaveCheckInRequest,
  SaveCheckInResponse,
} from '@/api/contract'
import type {
  CreateEventRequest,
  DeleteEventQuery,
  EditEventRequest,
  EventDetail,
  Habits,
  Profile,
  Schedule,
  SeriesDeletePreview,
} from '@/pure/types'

import { createLiveCy, type CySource } from './cy-source'
import type { FriendsSource } from './friends-source'

export interface ApiFailure {
  readonly kind: 'offline' | 'unauthorized' | 'rate_limited' | 'server' | 'refused' | 'unreadable'
  readonly status?: number
  readonly code?: ErrorCode
  readonly retryAfterSec?: number
  /** With `event_changed` and `already_exists`: the event as stored now. */
  readonly event?: EventDetail
}

export type ApiResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: ApiFailure }

export interface ScheduleQuery {
  /** YYYY-MM-DD; at most 7 days with `to`, both included. */
  readonly from: string
  readonly to: string
  readonly timeZone?: string
}

export interface HabitsQuery {
  readonly timeZone?: string
}

/** No call throws: each resolves to its data or to why there is none. */
export interface CybondSource extends FriendsSource {
  getProfile(): Promise<ApiResult<Profile>>
  getSchedule(query: ScheduleQuery): Promise<ApiResult<Schedule>>
  getEvent(eventId: string): Promise<ApiResult<EventDetail>>
  getHabits(query?: HabitsQuery): Promise<ApiResult<Habits>>
  saveCheckIn(eventId: string, checkIn: SaveCheckInRequest): Promise<ApiResult<SaveCheckInResponse>>
  createEvent(request: CreateEventRequest): Promise<ApiResult<CreateEventResponse>>
  editEvent(eventId: string, request: EditEventRequest): Promise<ApiResult<EditEventResponse>>
  deleteEvent(eventId: string, query: DeleteEventQuery): Promise<ApiResult<DeleteEventResponse>>
  getSeriesDeletePreview(eventId: string): Promise<ApiResult<SeriesDeletePreview>>
  /** The chats with Cy. */
  readonly cy: CySource
}

const CLOSED = { ok: false, error: { kind: 'unauthorized' } } as const

/**
 * The API client, for as long as `isOpen`: after that nothing is sent, and an answer still on its
 * way reaches nobody.
 */
export function createLiveSource(client: CybondSource, isOpen: () => boolean): CybondSource {
  async function whileOpen<T>(call: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    if (!isOpen()) return CLOSED
    const answer = await call()
    return isOpen() ? answer : CLOSED
  }

  return {
    // Friends.
    getFriends: () => whileOpen(() => client.getFriends()),
    acceptFriendRequest: (id) => whileOpen(() => client.acceptFriendRequest(id)),
    declineFriendRequest: (id) => whileOpen(() => client.declineFriendRequest(id)),
    removeFriend: (id) => whileOpen(() => client.removeFriend(id)),
    getFriendWeek: (id, query) => whileOpen(() => client.getFriendWeek(id, query)),

    getProfile: () => whileOpen(() => client.getProfile()),
    getSchedule: (query) => whileOpen(() => client.getSchedule(query)),
    getEvent: (eventId) => whileOpen(() => client.getEvent(eventId)),
    getHabits: (query) => whileOpen(() => client.getHabits(query)),
    saveCheckIn: (eventId, checkIn) => whileOpen(() => client.saveCheckIn(eventId, checkIn)),
    createEvent: (created) => whileOpen(() => client.createEvent(created)),
    editEvent: (eventId, edit) => whileOpen(() => client.editEvent(eventId, edit)),
    deleteEvent: (eventId, query) => whileOpen(() => client.deleteEvent(eventId, query)),
    getSeriesDeletePreview: (eventId) => whileOpen(() => client.getSeriesDeletePreview(eventId)),
    cy: createLiveCy(client.cy, isOpen, whileOpen),
  }
}
