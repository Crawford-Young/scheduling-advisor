import { QueryClient } from '@tanstack/react-query'

import type { Chat } from '@/pure/chat-types'
import { createKeptOutbox, type KeptOutbox } from '@/storage/kept-outbox'
import { createMemoryStore } from '@/storage/key-value'

import { createCyTalks, type CyTalks, type Place } from './cy-talks'
import { chatKey } from './queries'
import type { CybondSource } from './source'
import { createFakeCy, type FakeCy } from './testing-cy'

const CHAT: Chat = {
  id: 'a',
  title: 'Made up',
  updatedAt: '2027-01-05T12:00:00.000Z',
  canSend: true,
  replyPending: false,
  messages: [{ id: 'm0', role: 'user', text: 'Hi' }],
}

interface Opened {
  readonly server: FakeCy
  readonly client: QueryClient
  readonly talks: CyTalks
  readonly place: Place
}

let stop: () => void

function open(kept: KeptOutbox | null, isLoaded = true): Opened {
  const server = createFakeCy(CHAT)
  const client = new QueryClient()
  const mode = kept === null ? 'demo' : 'live'
  if (isLoaded) client.setQueryData(chatKey(mode, 'a'), CHAT)
  const talks = createCyTalks(client, mode, kept)
  const unsubscribe = talks.start()
  stop = () => {
    unsubscribe()
    client.clear()
  }
  const source = { cy: server.source } as unknown as CybondSource
  return { server, client, talks, place: { source, timeZone: 'UTC' } }
}
const nextTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const outboxOf = ({ talks }: Opened): readonly string[] =>
  talks.store.getState().outbox.map(({ text, state }) => `${text} (${state})`)

afterEach(() => stop())

it('keeps nothing on the phone in the demo, and holds what was not sent all the same', async () => {
  const opened = open(null)
  const { server, talks, place } = opened
  server.fails.sendMessage = { kind: 'offline' }
  await talks.knownAs('demo')
  await talks.send(place, 'a', 'Made up')
  expect(outboxOf(opened)).toEqual(['Made up (not_sent)'])
})

it('drops at once what an earlier run kept when the loaded chat lists it', async () => {
  const kept = createKeptOutbox(createMemoryStore())
  const one = {
    chatId: 'a',
    text: 'Hi',
    state: 'not_sent',
    why: { kind: 'offline' },
    above: null,
  } as const
  const outbox = [
    { ...one, id: 'm0' },
    { ...one, id: 'm1', text: 'And then?' },
  ]
  await kept.save({ account: 'own', outbox })
  const opened = open(kept)
  await nextTick()
  expect(outboxOf(opened)).toEqual(['And then? (not_sent)'])
  expect((await kept.read()).outbox).toMatchObject([{ id: 'm1', above: ['m0'] }])
})

it('takes a message at the first line, also when the chat was never loaded', async () => {
  const opened = open(createKeptOutbox(createMemoryStore()), false)
  const { server, talks, place } = opened
  void talks.send(place, 'a', 'And then?')
  await nextTick()
  expect(talks.store.getState().outbox).toMatchObject([{ above: null, state: 'sending' }])
  server.asked[0]!.say({ type: 'waiting' })
  expect(outboxOf(opened)).toEqual([])
  expect(talks.store.getState().talks.a?.turns).toMatchObject([{ text: 'And then?', above: null }])
})

it('asks for a missing reply once, and waits when Cy is at it already', async () => {
  const { server, talks, place } = open(createKeptOutbox(createMemoryStore()))
  const asked = { id: 'm0', text: 'Hi' }
  const first = talks.askAgain(place, 'a', asked)
  await talks.askAgain(place, 'a', asked)
  expect(server.asked).toHaveLength(1)
  server.asked[0]!.refuse({ kind: 'refused', status: 409, code: 'turn_in_flight' })
  await first
  expect(talks.store.getState().talks.a?.turns).toMatchObject([{ state: 'finding' }])
  expect(talks.store.getState().outbox).toEqual([])
})
