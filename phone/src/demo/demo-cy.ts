/** A made-up Cy: a chat from before, and answers to a few set questions. Nothing leaves the phone. */
import type { AnsweredCard, CySource, ReplyLine } from '@/data/cy-source'
import type { CybondSource } from '@/data/source'
import type { CardOutcome, Chat, ChatCard, ChatListItem, ChatMessage } from '@/pure/chat-types'
import { addDays, localDateOf, todayIn, zonedTime } from '@/pure/days'
import { formatTimeRange } from '@/pure/event-time'
import { instantAt } from '@/pure/zone'

import { notFound, ok, refused } from './demo-answers'
import type { DemoEvent } from './demo-data'

const CONFLICT = 409
/** About as fast as somebody reads. */
const PAUSE_MS = 250
const EARLIER_MS = 3_600_000
const MOVED = 'Grocery run'
const TODAY_CHAT = '00000000-0000-4000-8000-000000000c01'
const WORKOUT = { title: 'Workout', from: [17, 30], to: [18, 15] } as const
const UNKNOWN =
  "This is the demo, so Cy isn't connected. Sign in to ask your own questions. " +
  'Here you can try "Move my grocery run".'

export interface DemoCyOptions {
  readonly events: ReadonlyMap<string, DemoEvent>
  readonly writes: Pick<CybondSource, 'createEvent' | 'editEvent'>
  readonly now: () => Date
  readonly zone: string
}

interface Reply {
  readonly text: string
  readonly card?: ChatCard
}

interface HeldChat {
  readonly title: string | null
  readonly updatedAt: string
  readonly messages: readonly ChatMessage[]
}

/** What the demo's cards propose: a new event, or another time for one. */
type Proposal =
  | {
      readonly create: { readonly title: string; readonly startAt: string; readonly endAt: string }
    }
  | {
      readonly eventId: string
      readonly timeSeen: {
        readonly startAt: string
        readonly endAt: string | null
        readonly allDay: boolean
      }
      readonly startAt: string
      readonly endAt: string
    }

const simple = (text: string): string => text.toLowerCase().replace(/[^a-z ]/g, '')
const pause = (): Promise<void> => new Promise((done) => setTimeout(done, PAUSE_MS))

export function createDemoCy({ events, writes, now, zone }: DemoCyOptions): CySource {
  const cards = new Map<string, ChatCard>()
  const declined = new Set<string>()
  let made = 0
  const newId = (): string => {
    made += 1
    return `00000000-0000-4000-8000-0000000d${String(made).padStart(4, '0')}`
  }

  const when = (startAt: string, endAt: string | null): string => {
    const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: zone })
    return `${day.format(new Date(startAt))}, ${formatTimeRange(startAt, endAt, zone, false)}`
  }
  const tomorrow = (): string => addDays(todayIn(now().getTime(), zone), 1)
  const on = (date: string, hour: number, minute: number): string =>
    instantAt(date, hour, minute, zone).toISOString()

  const card = (parts: Pick<ChatCard, 'kind' | 'action' | 'title' | 'before' | 'lines'>) => ({
    id: newId(),
    notes: [],
    ...parts,
  })

  function tomorrowText(): Reply {
    const date = tomorrow()
    const found = [...events.values()]
      .filter(({ startAt }) => localDateOf(startAt, zone) === date)
      .sort((one, other) => one.startAt.localeCompare(other.startAt))
      .map(({ title, startAt, endAt, allDay }) =>
        allDay
          ? `- ${title}, all day`
          : `- ${title}, ${formatTimeRange(startAt, endAt, zone, false)}`,
      )
    return found.length === 0
      ? { text: 'Nothing is planned for tomorrow.' }
      : { text: ['Tomorrow you have:', ...found].join('\n') }
  }

  function moveCard(): Reply {
    const event = [...events.values()].find(({ title }) => title === MOVED)
    if (event === undefined) return { text: 'There is nothing left to move.' }
    const { id, title, startAt, endAt, allDay } = event
    const date = addDays(localDateOf(startAt, zone), 1)
    const { hour, minute } = zonedTime(startAt, zone)
    const start = on(date, hour, minute)
    const length = Date.parse(endAt!) - Date.parse(startAt)
    const end = new Date(Date.parse(start) + length).toISOString()
    const proposal: Proposal = {
      eventId: id,
      timeSeen: { startAt, endAt, allDay },
      startAt: start,
      endAt: end,
    }
    return {
      text: 'The next day has room at the same time. Shall I move it there?',
      card: {
        ...card({
          kind: 'change_event',
          action: 'move',
          title,
          before: [when(startAt, endAt)],
          lines: [when(start, end)],
        }),
        proposal: { ...proposal },
      },
    }
  }

  function workoutCard(): Reply {
    const { title, from, to } = WORKOUT
    const startAt = on(tomorrow(), ...from)
    const endAt = on(tomorrow(), ...to)
    return {
      text: 'Tomorrow evening is free before your chapter. This would fit:',
      card: {
        ...card({
          kind: 'add_event',
          action: 'add',
          title,
          before: [],
          lines: [when(startAt, endAt)],
        }),
        proposal: { create: { title, startAt, endAt } },
      },
    }
  }

  const ANSWERS = new Map<string, () => Reply>([
    ['whats on tomorrow', tomorrowText],
    ['move my grocery run', moveCard],
    ['find time for a workout', workoutCard],
  ])

  const chats = new Map<string, HeldChat>([
    [
      TODAY_CHAT,
      {
        title: 'When can I take a walk today?',
        updatedAt: new Date(now().getTime() - EARLIER_MS).toISOString(),
        messages: [
          { id: newId(), role: 'user', text: 'When can I take a walk today?' },
          {
            id: newId(),
            role: 'assistant',
            text: 'After your **grocery run** the afternoon is free until 5:30 PM. How about 2:00 PM?',
          },
        ],
      },
    ],
  ])

  const itemOf = (id: string, { title, updatedAt }: HeldChat): ChatListItem => ({
    id,
    title,
    updatedAt,
  })

  function mark(chatId: string, from: string, to: string): void {
    const chat = chats.get(chatId)!
    const messages = chat.messages.map((message) => ({
      ...message,
      text: message.text.replace(from, to),
    }))
    chats.set(chatId, { ...chat, messages })
  }

  async function carryOut(id: string, proposal: Proposal): Promise<CardOutcome> {
    if ('create' in proposal) {
      const answer = await writes.createEvent({ id, ...proposal.create })
      return answer.ok || answer.error.code === 'already_exists' ? 'done' : 'failed'
    }
    const { eventId, timeSeen, startAt, endAt } = proposal
    if (!events.has(eventId)) return 'missing'
    // The event as it would be already is no change, so a repeat is `done` too.
    const answer = await writes.editEvent(eventId, { scope: 'event', timeSeen, startAt, endAt })
    if (answer.ok) return 'done'
    return answer.error.code === 'event_fixed' ? 'fixed' : 'changed'
  }

  return {
    async getChats() {
      const held = [...chats]
        .filter(([, { messages }]) => messages.length > 0)
        .sort(([, one], [, other]) => other.updatedAt.localeCompare(one.updatedAt))
      return ok({ chats: held.map(([id, chat]) => itemOf(id, chat)) })
    },
    async createChat(id) {
      const chat = chats.get(id) ?? { title: null, updatedAt: now().toISOString(), messages: [] }
      chats.set(id, chat)
      return ok({ chat: itemOf(id, chat) })
    },
    async getChat(id) {
      const chat = chats.get(id)
      if (chat === undefined) return notFound()
      const { messages } = chat
      const answered: Chat = {
        ...itemOf(id, chat),
        canSend: true,
        replyPending: messages.at(-1)?.role === 'user',
        messages,
      }
      return ok(answered)
    },
    async sendMessage(chatId, { id, text }, onLine) {
      const chat = chats.get(chatId)
      if (chat === undefined) return notFound()
      if (chat.messages.some((message) => message.id === id)) {
        return refused(CONFLICT, 'already_answered')
      }
      const asked = [...chat.messages, { id, role: 'user' as const, text }]
      const title = chat.title ?? text
      chats.set(chatId, { title, updatedAt: now().toISOString(), messages: asked })

      const reply = (ANSWERS.get(simple(text)) ?? ((): Reply => ({ text: UNKNOWN })))()
      const lines: ReplyLine[] = [
        { type: 'waiting' },
        ...reply.text.split(/(?<=[.:?] )/).map((part) => ({ type: 'text' as const, text: part })),
      ]
      if (reply.card !== undefined) {
        cards.set(reply.card.id, reply.card)
        lines.push({ type: 'card', card: reply.card })
      }
      for (const line of lines) {
        onLine(line)
        await pause()
      }
      const proposed = reply.card === undefined ? '' : `\nProposed: ${reply.card.title}`
      const answered = { id: newId(), role: 'assistant' as const, text: reply.text + proposed }
      chats.set(chatId, {
        title,
        updatedAt: now().toISOString(),
        messages: [...asked, answered],
      })
      return ok('done')
    },
    async confirmCard(chatId, { id }: AnsweredCard) {
      const held = cards.get(id)
      if (held === undefined) return notFound()
      if (declined.has(id)) return ok<CardOutcome>('declined')
      const outcome = await carryOut(id, held.proposal as unknown as Proposal)
      if (outcome === 'done') mark(chatId, `Proposed: ${held.title}`, `Confirmed: ${held.title}`)
      return ok(outcome)
    },
    async declineCard(_, { card: { id } }) {
      if (!cards.has(id)) return notFound()
      declined.add(id)
      return ok('done')
    },
  }
}
