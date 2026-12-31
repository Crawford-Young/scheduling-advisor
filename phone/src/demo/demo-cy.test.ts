import type { ReplyLine } from '@/data/cy-source'
import type { CybondSource } from '@/data/source'
import type { ChatCard } from '@/pure/chat-types'

import { createDemoSource } from './demo-source'

const ZONE = 'America/Chicago'
const CHAT = '00000000-0000-4000-8000-0000000000c1'
const WEEK = { from: '2027-01-03', to: '2027-01-09' }
const missing = { ok: false, error: { kind: 'refused', status: 404, code: 'not_found' } }

let source: CybondSource
let sent: number

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse('2027-01-05T15:00:00.000Z') })
  source = createDemoSource({ timeZone: ZONE })
  sent = 0
})
afterEach(() => jest.useRealTimers())

async function ask(text: string, chatId = CHAT) {
  const seen: ReplyLine[] = []
  sent += 1
  const id = `00000000-0000-4000-8000-00000000000${sent}`
  const end = source.cy.sendMessage(chatId, { id, text, timeZone: ZONE }, (line) => seen.push(line))
  await jest.runAllTimersAsync()
  return {
    end: await end,
    said: seen.map((line) => (line.type === 'text' ? line.text : '')).join(''),
    cards: seen.flatMap((line) => (line.type === 'card' ? [line.card] : [])),
  }
}

const answer = ({ id, proposal }: ChatCard) =>
  ({ id, kind: 'change_event', proposal: proposal! }) as const

async function titled(title: string) {
  const answered = await source.getSchedule({ ...WEEK, timeZone: ZONE })
  if (!answered.ok) throw new Error('no week')
  return answered.data.events.filter((event) => event.title === title)
}

async function chat(chatId = CHAT) {
  const answered = await source.cy.getChat(chatId)
  if (!answered.ok) throw new Error('no chat')
  return answered.data
}

it('has a chat from before, with a title', async () => {
  const answered = await source.cy.getChats()
  if (!answered.ok) throw new Error('no chats')
  expect(answered.data.chats).toHaveLength(1)
  const [first] = answered.data.chats
  const held = await chat(first!.id)
  expect(held.title).toBe('When can I take a walk today?')
  expect(held.messages.map(({ role }) => role)).toEqual(['user', 'assistant'])
})

it('lists a new chat once it holds a message, the last used first', async () => {
  await source.cy.createChat(CHAT)
  expect(await source.cy.getChats()).toMatchObject({ data: { chats: { length: 1 } } })
  jest.advanceTimersByTime(1000)
  await ask('Hello')

  expect(await source.cy.getChats()).toMatchObject({
    data: { chats: [{ id: CHAT, title: 'Hello' }, {}] },
  })
  expect(await source.cy.createChat(CHAT)).toMatchObject({ data: { chat: { title: 'Hello' } } })
})

it('says it is the demo to anything it has no answer for', async () => {
  await source.cy.createChat(CHAT)
  const { end, said, cards } = await ask('What is love?')

  expect(end).toEqual({ ok: true, data: 'done' })
  expect(said).toBe(
    "This is the demo, so Cy isn't connected. Sign in to ask your own questions. " +
      'Here you can try "Move my grocery run".',
  )
  expect(cards).toEqual([])
  expect((await chat()).messages.map(({ text }) => text)).toEqual(['What is love?', said])
})

it('tells what is on tomorrow from the demo’s own week', async () => {
  await source.cy.createChat(CHAT)
  const { said } = await ask("what's on tomorrow")
  expect(said).toBe(
    'Tomorrow you have:\n- Morning stretch, 7:00 to 7:20 AM\n- Dentist, 10:00 to 11:00 AM\n' +
      '- Read a chapter, 9:00 to 9:30 PM',
  )
})

it('moves an event in the demo’s week, once, when its card is confirmed', async () => {
  await source.cy.createChat(CHAT)
  const { cards, said } = await ask('Move my grocery run')
  const [card] = cards
  expect(card).toMatchObject({
    action: 'move',
    title: 'Grocery run',
    before: ['Tuesday, 12:00 to 12:45 PM'],
    lines: ['Wednesday, 12:00 to 12:45 PM'],
  })
  expect((await chat()).messages.at(-1)!.text).toBe(`${said}\nProposed: Grocery run`)
  expect((await titled('Grocery run'))[0]!.localDate).toBe('2027-01-05')

  expect(await source.cy.confirmCard(CHAT, answer(card!))).toEqual({ ok: true, data: 'done' })
  expect(await source.cy.confirmCard(CHAT, answer(card!))).toEqual({ ok: true, data: 'done' })

  expect((await titled('Grocery run')).map(({ localDate }) => localDate)).toEqual(['2027-01-06'])
  expect((await chat()).messages.at(-1)!.text).toBe(`${said}\nConfirmed: Grocery run`)
})

it('adds a workout, once, when its card is confirmed', async () => {
  await source.cy.createChat(CHAT)
  const [card] = (await ask('Find time for a workout')).cards
  expect(card).toMatchObject({ action: 'add', before: [], lines: ['Wednesday, 5:30 to 6:15 PM'] })

  await source.cy.confirmCard(CHAT, answer(card!))
  expect(await source.cy.confirmCard(CHAT, answer(card!))).toEqual({ ok: true, data: 'done' })

  expect(await titled('Workout')).toMatchObject([{ localDate: '2027-01-06' }])
})

it('changes nothing when a card is skipped', async () => {
  await source.cy.createChat(CHAT)
  const [card] = (await ask('Move my grocery run')).cards
  const decline = { card: answer(card!), timeZone: ZONE }

  expect(await source.cy.declineCard(CHAT, decline)).toEqual({ ok: true, data: 'done' })
  expect(await source.cy.confirmCard(CHAT, answer(card!))).toEqual({ ok: true, data: 'declined' })
  expect((await titled('Grocery run'))[0]!.localDate).toBe('2027-01-05')
})

it('says so when the event was changed or deleted in the meantime', async () => {
  await source.cy.createChat(CHAT)
  const [card] = (await ask('Move my grocery run')).cards
  const [event] = await titled('Grocery run')
  const { id, startAt, endAt, allDay } = event!
  const time = { startAt: startAt, endAt: endAt!, allDay }
  const endsLater = { endAt: '2027-01-05T19:00:00.000Z' }
  await source.editEvent(id, { scope: 'event', timeSeen: time, ...endsLater })
  expect(await source.cy.confirmCard(CHAT, answer(card!))).toEqual({ ok: true, data: 'changed' })

  await source.deleteEvent(id, { scope: 'event' })
  expect(await source.cy.confirmCard(CHAT, answer(card!))).toEqual({ ok: true, data: 'missing' })
  expect((await ask('Move my grocery run')).said).toContain('nothing left to move')
})

it('answers like the server to what it does not know or has answered', async () => {
  const card = { id: 'k9', kind: 'habit', proposal: {} } as const
  expect(await source.cy.getChat(CHAT)).toEqual(missing)
  expect(await source.cy.confirmCard(CHAT, card)).toEqual(missing)
  expect(await source.cy.declineCard(CHAT, { card, timeZone: ZONE })).toEqual(missing)
  expect((await ask('Hello')).end).toEqual(missing)

  await source.cy.createChat(CHAT)
  await ask('Hello')
  sent -= 1
  expect((await ask('Hello')).end).toMatchObject({ error: { code: 'already_answered' } })
})
