import { act, cleanup, renderHook } from '@testing-library/react-native'
import type { ReactElement, ReactNode } from 'react'

import type { Chat, ChatMessage } from '@/pure/chat-types'
import { createKeptOutbox } from '@/storage/kept-outbox'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { DataProvider } from './DataProvider'
import type { ApiFailure, CybondSource } from './source'
import { chatOf, createFakeCy, MOVE_CARD, said, type FakeCy } from './testing-cy'
import { appGoes, networkGoes, PROFILE } from './testing-stays'
import { useCy, type Cy } from './useCy'
import { useHabits } from './useHabits'
import { useWeek } from './useWeek'

let mockIds = 0
jest.mock('expo-crypto', () => ({ randomUUID: () => `id-${String((mockIds += 1))}` }))

const ZONE = 'UTC'
/** A Tuesday at noon. */
const NOW = Date.parse('2027-01-05T12:00:00.000Z')
const SECOND = 1_000
const LOOK = 4 * SECOND
/** Past the one retry. */
const SETTLED = 5 * SECOND

jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: ZONE, hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

const OFFLINE: ApiFailure = { kind: 'offline' }
const refused = (code: NonNullable<ApiFailure['code']>): ApiFailure => ({
  kind: 'refused',
  status: 409,
  code,
})

const OLD = chatOf('old', { messages: said('me: Hi', 'cy: Hello.') })
const NEW = chatOf('new', {
  updatedAt: '2027-01-05T10:00:00.000Z',
  messages: said('me: Am I free?', 'cy: Yes.'),
})

let server: FakeCy
let account: string
const loads = {
  getSchedule: jest.fn(({ from, to }: { readonly from: string; readonly to: string }) =>
    Promise.resolve({
      ok: true as const,
      data: { timeZone: ZONE, from, to, events: [], truncated: false },
    }),
  ),
  getHabits: jest.fn(() =>
    Promise.resolve({
      ok: true as const,
      data: { timeZone: ZONE, weekStart: '2027-01-03', weekEnd: '2027-01-09', habits: [] },
    }),
  ),
}

async function pass(ms: number): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

interface Shown {
  readonly cy: () => Cy
  readonly unmount: () => Promise<void>
}

async function open(
  from: FakeCy = server,
  store: KeyValueStore = createMemoryStore(),
): Promise<Shown> {
  const source = {
    ...loads,
    getProfile: () => Promise.resolve({ ok: true, data: { ...PROFILE, id: account } }),
    cy: from.source,
  } as unknown as CybondSource
  const Data = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="live" makeSource={() => source} store={store}>
      {children}
    </DataProvider>
  )
  const { result, unmount } = await renderHook(
    () => {
      // The other tabs, which hold the week and the habits.
      useWeek()
      useHabits()
      return useCy()
    },
    { wrapper: Data },
  )
  await pass(10)
  return { cy: () => result.current, unmount }
}

async function send({ cy }: Shown, text: string): Promise<void> {
  await act(() => cy().setDraft(text))
  await act(() => cy().send())
}

const last = (): FakeCy['asked'][number] => server.asked.at(-1)!
const say = (text: string): Promise<void> => act(() => last().say({ type: 'text', text }))
/** The rows as words: what was said by whom, and cards by their title. */
const rows = ({ cy }: Shown): readonly string[] =>
  cy().rows.map((row) =>
    'text' in row
      ? `me: ${row.text}${row.unsent === undefined ? '' : ` (${row.unsent.state})`}`
      : row.pieces
          .map((piece) => (piece.kind === 'card' ? `[${piece.card.title}]` : piece.text))
          .join(' '),
  )

/** What the server holds of a chat from now on. */
function hold(id: string, over: Partial<Chat>): void {
  server.chats.set(id, { ...(server.chats.get(id) ?? chatOf(id)), ...over })
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  jest.clearAllMocks()
  server = createFakeCy(OLD, NEW)
  account = 'own'
})
afterEach(async () => {
  await appGoes('active')
  await networkGoes(true)
  await cleanup()
  jest.useRealTimers()
})

describe('which chat is open', () => {
  it('is the newest one, and stays that when another one becomes newer', async () => {
    const shown = await open()
    expect(shown.cy()).toMatchObject({ status: 'ready', chatId: 'new', tail: null, canSend: true })
    expect(rows(shown)).toEqual(['me: Am I free?', 'Yes.'])
    expect(shown.cy().chats.items?.map(({ id }) => id)).toEqual(['new', 'old'])

    hold('old', { updatedAt: '2027-01-05T11:00:00.000Z' })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy().chats.items?.map(({ id }) => id)).toEqual(['old', 'new'])
    expect(shown.cy().chatId).toBe('new')
  })

  it('is an empty one when there is none, which no request is made for', async () => {
    server = createFakeCy()
    const shown = await open()
    expect(shown.cy()).toMatchObject({ status: 'ready', rows: [], tail: null })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy().refreshing).toBe(false)
    expect(server.source.getChat).not.toHaveBeenCalled()
    expect(server.source.createChat).not.toHaveBeenCalled()
  })

  it('is another one when chosen, each with the text typed in it', async () => {
    const shown = await open()
    await act(() => shown.cy().setDraft('for the new one'))
    await act(() => shown.cy().open('old'))
    await pass(10)
    expect(rows(shown)).toEqual(['me: Hi', 'Hello.'])
    expect(shown.cy().draft).toBe('')
    await act(() => shown.cy().open('new'))
    expect(shown.cy().draft).toBe('for the new one')
  })

  it('goes back to the same empty chat while nothing was sent in it', async () => {
    const shown = await open()
    await act(() => shown.cy().startNew())
    const { chatId } = shown.cy()
    expect(shown.cy()).toMatchObject({ status: 'ready', rows: [] })
    await act(() => shown.cy().open('old'))
    await act(() => shown.cy().startNew())
    expect(shown.cy().chatId).toBe(chatId)
  })

  it('says why no chat is there, and tries again', async () => {
    server.fails.getChats = OFFLINE
    const shown = await open()
    expect(shown.cy().status).toBe('loading')
    await pass(SETTLED)
    expect(shown.cy()).toMatchObject({ status: 'error', stale: 'offline', chatId: null })
    expect(shown.cy().chats.stale).toBe('offline')

    delete server.fails.getChats
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy()).toMatchObject({ status: 'ready', stale: null, chatId: 'new' })
  })

  it('keeps what is typed before a chat is there for the one that comes', async () => {
    server.fails.getChats = OFFLINE
    const shown = await open()
    await act(() => shown.cy().setDraft('Typed early'))
    expect(shown.cy()).toMatchObject({ status: 'loading', draft: 'Typed early' })
    await pass(SETTLED)
    expect(shown.cy()).toMatchObject({ status: 'error', draft: 'Typed early' })
    await act(() => shown.cy().send())
    expect(server.asked).toHaveLength(0)

    delete server.fails.getChats
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy()).toMatchObject({ chatId: 'new', draft: 'Typed early' })
    await act(() => shown.cy().open('old'))
    expect(shown.cy().draft).toBe('')
  })

  it('takes what is typed before a chat is there into a new one', async () => {
    server.fails.getChats = OFFLINE
    const shown = await open()
    await act(() => shown.cy().setDraft('Typed early'))
    await act(() => shown.cy().startNew())
    expect(shown.cy()).toMatchObject({ status: 'ready', draft: 'Typed early' })
    await act(() => shown.cy().send())
    expect(last().request.text).toBe('Typed early')
  })

  it('can start a new chat while the others do not load', async () => {
    server.fails.getChats = OFFLINE
    const shown = await open()
    await act(() => shown.cy().startNew())
    expect(shown.cy()).toMatchObject({ status: 'ready', rows: [] })
  })

  it('keeps a loaded chat when a newer load fails', async () => {
    const shown = await open()
    server.fails.getChat = OFFLINE
    await act(() => shown.cy().refresh())
    await pass(SETTLED)
    expect(shown.cy()).toMatchObject({ status: 'ready', stale: 'offline', loadedAtMs: NOW })
    expect(rows(shown)).toHaveLength(2)
  })

  it('tells a chat that is gone from one that did not load', async () => {
    const shown = await open()
    server.chats.delete('old')
    await act(() => shown.cy().open('old'))
    await pass(10)
    expect(shown.cy().status).toBe('gone')
  })
})

describe('sending', () => {
  it('shows the text at once in the chat, and shows the reply as it comes', async () => {
    const shown = await open()
    await send(shown, ' Free on Friday? ')
    expect(shown.cy()).toMatchObject({ isAnswering: true, draft: '' })
    expect(rows(shown).at(-1)).toBe('me: Free on Friday? (sending)')
    const { chatId, request, end } = last()
    expect(chatId).toBe('new')
    expect(request).toEqual({
      id: expect.stringMatching(/^id-/) as string,
      text: 'Free on Friday?',
      timeZone: ZONE,
    })

    await act(() => last().say({ type: 'waiting' }))
    expect(shown.cy()).toMatchObject({ isAnswering: true, draft: '' })
    expect(shown.cy().tail).toEqual({ how: 'writing' })
    expect(rows(shown).at(-1)).toBe('me: Free on Friday?')
    await say('You ')
    await say('are.')
    expect(rows(shown).at(-1)).toBe('You are.')

    hold('new', {
      messages: [
        ...NEW.messages,
        { id: request.id, role: 'user', text: request.text },
        { id: 'r', role: 'assistant', text: 'You are.' },
      ],
    })
    await act(() => end('done'))
    await pass(10)
    expect(shown.cy()).toMatchObject({ isAnswering: false, tail: null })
    expect(rows(shown).slice(-2)).toEqual(['me: Free on Friday?', 'You are.'])
  })

  it('sends nothing without words, and nothing while a reply is written', async () => {
    const shown = await open()
    await send(shown, '  ')
    expect(server.asked).toHaveLength(0)
    await act(() => shown.cy().setDraft('One'))
    // Two taps before the screen is drawn again.
    await act(() => {
      shown.cy().send()
      shown.cy().send()
    })
    expect(server.asked).toHaveLength(1)
    await say('Well')
    await send(shown, 'Two')
    expect(server.asked).toHaveLength(1)
    expect(shown.cy().draft).toBe('Two')
  })

  it('makes a new chat on the server first, and lists it afterwards', async () => {
    const shown = await open()
    await act(() => shown.cy().startNew())
    await send(shown, 'Plan my day')
    const { chatId } = shown.cy()
    expect(server.source.createChat.mock.calls).toEqual([[chatId]])
    expect(last().chatId).toBe(chatId)
    await say('Sure.')
    hold(chatId!, {
      title: 'Plan my day',
      updatedAt: '2027-01-05T12:00:00.000Z',
      messages: [{ id: last().request.id, role: 'user', text: 'Plan my day' }],
    })
    await act(() => last().end('done'))
    await pass(10)
    expect(shown.cy().chats.items?.[0]?.title).toBe('Plan my day')
    expect(rows(shown)).toEqual(['me: Plan my day', 'Sure.'])

    await act(() => shown.cy().startNew())
    expect(shown.cy().chatId).not.toBe(chatId)
    expect(rows(shown)).toEqual([])
  })

  it('takes one new id for a chat whose id cannot be used', async () => {
    const shown = await open()
    await act(() => shown.cy().startNew())
    const { chatId: refusedId } = shown.cy()
    server.source.createChat.mockResolvedValueOnce({ ok: false, error: refused('not_saved') })
    await send(shown, 'Hello')
    const { chatId } = shown.cy()
    expect(chatId).not.toBe(refusedId)
    expect(last().chatId).toBe(chatId)
    await say('Hi.')
    expect(rows(shown)).toEqual(['me: Hello', 'Hi.'])
    expect(shown.cy().draft).toBe('')
  })

  it('leaves another chat open when the new one gets its other id', async () => {
    const shown = await open()
    await act(() => shown.cy().startNew())
    let answer = (): void => undefined
    server.source.createChat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ ok: false, error: refused('not_saved') })
        }),
    )
    await send(shown, 'Hello')
    await act(() => shown.cy().open('old'))
    await act(() => answer())
    expect(shown.cy().chatId).toBe('old')
    expect(server.asked).toHaveLength(1)
  })

  it('keeps the message and says why when no chat could be made', async () => {
    const shown = await open()
    await act(() => shown.cy().startNew())
    server.fails.createChat = OFFLINE
    await send(shown, 'Hello')
    expect(shown.cy()).toMatchObject({ draft: '', isAnswering: false })
    expect(shown.cy().rows).toEqual([
      {
        id: expect.anything() as string,
        text: 'Hello',
        unsent: { state: 'not_sent', why: OFFLINE },
      },
    ])
  })

  it('sends the same id and text again, and gives what is typed anew another id', async () => {
    const shown = await open()
    server.fails.sendMessage = OFFLINE
    await send(shown, 'Free on Friday?')
    const { id } = shown.cy().rows.at(-1)!
    await act(() => shown.cy().retry(id))
    await act(() => shown.cy().retry(id))
    await send(shown, 'Free on Friday?')
    const sent = server.source.sendMessage.mock.calls.map(([, request]) => request.id)
    expect(sent.slice(0, 3)).toEqual([id, id, id])
    expect(sent[3]).not.toBe(id)
    expect(rows(shown).slice(2)).toEqual([
      'me: Free on Friday? (not_sent)',
      'me: Free on Friday? (not_sent)',
    ])
  })

  it('loads the week and the habits again after a reply', async () => {
    const shown = await open()
    await send(shown, 'Clear my Friday')
    await say('Done.')
    loads.getSchedule.mockClear()
    loads.getHabits.mockClear()
    await act(() => last().end('done'))
    await pass(10)
    expect(loads.getSchedule).toHaveBeenCalled()
    expect(loads.getHabits).toHaveBeenCalled()
  })
})

describe('a message that got no answer, and a later one that did', () => {
  /** The later message, answered; the server lists only that one after what it held. */
  async function answerNext(shown: Shown, text: string): Promise<void> {
    await send(shown, text)
    const { id } = last().request
    await say('Answer two.')
    hold('new', {
      messages: [
        ...NEW.messages,
        { id, role: 'user', text },
        { id: 'r', role: 'assistant', text: 'Answer two.' },
      ],
    })
    await act(() => last().end('done'))
    await pass(10)
  }

  it('stays above it when Cy refused it, and leaves the end to the new reply', async () => {
    const shown = await open()
    await send(shown, 'first')
    await act(() => last().end('refused'))
    await pass(10)
    expect(shown.cy().tail).toEqual({ how: 'refused' })

    await answerNext(shown, 'second')
    expect(rows(shown).slice(2)).toEqual(['me: first', 'me: second', 'Answer two.'])
    expect(shown.cy().tail).toBeNull()
    const count = server.asked.length
    await act(() => shown.cy().askAgain())
    expect(server.asked).toHaveLength(count)
  })

  it('stays above it when another reply was running, as one that was not sent', async () => {
    const shown = await open()
    await send(shown, 'first')
    await act(() => last().refuse(refused('turn_in_flight')))
    await pass(10)
    expect(rows(shown).slice(2)).toEqual(['me: first (not_sent)'])
    expect(shown.cy().tail).toBeNull()

    await answerNext(shown, 'second')
    expect(rows(shown).slice(2)).toEqual(['me: first (not_sent)', 'me: second', 'Answer two.'])
  })

  it('goes when the same words were sent again and answered', async () => {
    const shown = await open()
    await send(shown, 'Plan my week')
    const { id } = last().request
    hold('new', { messages: [...NEW.messages, { id, role: 'user', text: 'Plan my week' }] })
    await act(() => last().end('failed'))
    await pass(10)
    expect(shown.cy().tail?.how).toBe('failed')

    await answerNext(shown, 'Plan my week')
    expect(rows(shown).slice(2)).toEqual(['me: Plan my week', 'Answer two.'])
    expect(shown.cy().tail).toBeNull()
  })

  it('goes as well when they were sent again and answered somewhere else', async () => {
    const shown = await open()
    await send(shown, 'Plan my week')
    const { id } = last().request
    hold('new', { messages: [...NEW.messages, { id, role: 'user', text: 'Plan my week' }] })
    await act(() => last().end('failed'))
    await pass(10)
    hold('new', {
      messages: [
        ...NEW.messages,
        { id: 'w', role: 'user', text: 'Plan my week' },
        { id: 'r', role: 'assistant', text: 'Done.' },
      ],
    })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(rows(shown).slice(2)).toEqual(['me: Plan my week', 'Done.'])
    expect(shown.cy().tail).toBeNull()
  })
})

describe('a reply that is not whole', () => {
  it.each(['already_stored', 'already_answered'] as const)(
    'loads the chat when asking again comes to %s, and offers that no more',
    async (code) => {
      hold('new', { messages: said('me: Am I free?') })
      const shown = await open()
      await act(() => shown.cy().askAgain())
      server.source.getChat.mockClear()
      await act(() => last().refuse(refused(code)))
      await pass(10)
      expect(server.source.getChat).toHaveBeenCalled()
      expect(shown.cy()).toMatchObject({ tail: { how: 'stuck' }, isAnswering: false })
      expect(shown.cy().tail?.again).toBeUndefined()

      hold('new', { messages: said('me: Am I free?', 'cy: Yes.') })
      await act(() => shown.cy().refresh())
      await pass(10)
      expect(shown.cy().tail).toBeNull()
      expect(rows(shown)).toEqual(['me: Am I free?', 'Yes.'])
    },
  )

  it.each(['cut_off', 'failed'] as const)(
    '%s drops what came of it, and is asked for again with the same id',
    async (how) => {
      const shown = await open()
      await send(shown, 'Free on Friday?')
      await say('You a')
      const { id } = last().request
      hold('new', {
        messages: [...NEW.messages, { id, role: 'user', text: 'Free on Friday?' }],
      })
      await act(() => last().end(how))
      await pass(10)
      expect(rows(shown).at(-1)).toBe('me: Free on Friday?')
      expect(shown.cy().tail?.how).toBe(how)

      await act(() => shown.cy().setDraft('Next one'))
      await act(() => shown.cy().askAgain())
      expect(shown.cy()).toMatchObject({ isAnswering: true, tail: { how: 'writing' } })
      expect(last().request).toEqual({
        id,
        text: 'Free on Friday?',
        retry: true,
        timeZone: ZONE,
      })
      await say('You are.')
      expect(rows(shown).at(-1)).toBe('You are.')
      expect(shown.cy().draft).toBe('Next one')
    },
  )

  it('says why it could not be asked for again', async () => {
    hold('new', { messages: said('me: Am I free?') })
    const shown = await open()
    expect(shown.cy().tail?.how).toBe('unanswered')
    server.fails.sendMessage = refused('out_of_tokens')
    await act(() => shown.cy().askAgain())
    expect(shown.cy()).toMatchObject({
      tail: { how: 'unanswered', why: { code: 'out_of_tokens' } },
      isAnswering: false,
    })
    await act(() => shown.cy().askAgain())
    expect(server.source.sendMessage.mock.calls.map(([, { id, retry }]) => [id, retry])).toEqual([
      ['m1', true],
      ['m1', true],
    ])
  })

  it('offers nothing after one that stopped early or was refused', async () => {
    const shown = await open()
    for (const how of ['stopped_early', 'refused'] as const) {
      await send(shown, how)
      await say('Well')
      await act(() => last().end(how))
      await pass(10)
      expect(shown.cy().tail).toEqual({ how })
      const count = server.asked.length
      await act(() => shown.cy().askAgain())
      expect(server.asked).toHaveLength(count)
    }
  })
})

describe('a message without an answer that did arrive', () => {
  const listed = (id: string, ...after: readonly ChatMessage[]): readonly ChatMessage[] => [
    ...NEW.messages,
    { id, role: 'user', text: 'Free on Friday?' },
    ...after,
  ]
  const REPLY: ChatMessage = { id: 'r', role: 'assistant', text: 'You are.' }

  it('is of the chat once that is loaded, which happens right away', async () => {
    const shown = await open()
    await send(shown, ' Free on Friday? ')
    const { id } = last().request
    hold('new', { messages: listed(id, REPLY) })
    loads.getSchedule.mockClear()
    await act(() => last().refuse(OFFLINE))
    await pass(10)
    expect(shown.cy()).toMatchObject({ draft: '', tail: null })
    expect(rows(shown).slice(2)).toEqual(['me: Free on Friday?', 'You are.'])
    // Cy may have changed something.
    expect(loads.getSchedule).toHaveBeenCalled()
  })

  it('is looked for once the network is back, and not before', async () => {
    const shown = await open()
    await send(shown, 'Free on Friday?')
    const { id } = last().request
    await networkGoes(false)
    server.source.getChat.mockClear()
    await act(() => last().refuse(OFFLINE))
    await pass(10)
    expect(server.source.getChat).not.toHaveBeenCalled()
    expect(rows(shown).at(-1)).toBe('me: Free on Friday? (not_sent)')

    hold('new', { messages: listed(id), replyPending: true })
    await networkGoes(true)
    await pass(10)
    expect(rows(shown).at(-1)).toBe('me: Free on Friday?')
    expect(shown.cy().tail).toEqual({ how: 'looking' })
    hold('new', { messages: listed(id, REPLY), replyPending: false })
    await pass(LOOK + 10)
    expect(rows(shown).at(-1)).toBe('You are.')
  })

  it('stays not sent when the chat does not list it, and takes nothing typed since', async () => {
    const shown = await open()
    await send(shown, 'Free on Friday?')
    await act(() => last().refuse(OFFLINE))
    await act(() => shown.cy().setDraft('Next one'))
    await pass(10)
    expect(rows(shown).at(-1)).toBe('me: Free on Friday? (not_sent)')
    expect(shown.cy()).toMatchObject({ draft: 'Next one', isAnswering: false })
  })

  it('says why Cy could not be asked again, until a reply is there', async () => {
    hold('new', { messages: said('me: Am I free?') })
    const shown = await open()
    await act(() => shown.cy().askAgain())
    await act(() => last().refuse(OFFLINE))
    await pass(10)
    expect(shown.cy().tail).toMatchObject({ how: 'unanswered', again: { id: 'm1' }, why: OFFLINE })
    // The server has it, so it is not one that was not sent.
    expect(rows(shown)).toEqual(['me: Am I free?'])

    hold('new', { messages: said('me: Am I free?', 'cy: Yes.') })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy().tail).toBeNull()
  })

  it('is not looked for when the server refused it', async () => {
    const shown = await open()
    await send(shown, 'Free on Friday?')
    server.source.getChat.mockClear()
    await act(() => last().refuse(refused('out_of_tokens')))
    await pass(10)
    expect(server.source.getChat).not.toHaveBeenCalled()
  })
})

describe('a message that was not sent', () => {
  /** Refused in a chat the server doesn't know. */
  async function refusedInNew(store: KeyValueStore): Promise<Shown> {
    const shown = await open(server, store)
    await act(() => shown.cy().startNew())
    server.fails.createChat = OFFLINE
    await send(shown, 'Plan my trip')
    expect(rows(shown)).toEqual(['me: Plan my trip (not_sent)'])
    return shown
  }
  /** The app is closed, and opened again with what is on the phone. */
  async function again({ unmount }: Shown, store: KeyValueStore): Promise<Shown> {
    await unmount()
    return open(server, store)
  }

  it('in a new chat is there after another chat, and is sent as it was', async () => {
    const shown = await refusedInNew(createMemoryStore())
    const { chatId } = shown.cy()
    await act(() => shown.cy().open('old'))
    await pass(10)
    expect(rows(shown)).toEqual(['me: Hi', 'Hello.'])
    expect(shown.cy().chats).toMatchObject({
      unsent: [{ id: chatId, title: 'Plan my trip' }],
      withUnsent: [chatId],
    })
    await act(() => shown.cy().open(chatId!))
    await pass(10)
    expect(shown.cy()).toMatchObject({ status: 'ready', stale: null })

    delete server.fails.createChat
    const { id } = shown.cy().rows[0]!
    await act(() => shown.cy().retry(id))
    expect(server.source.createChat).toHaveBeenLastCalledWith(chatId)
    expect(last()).toMatchObject({ chatId, request: { id, text: 'Plan my trip' } })
    expect(last().request.retry).toBeUndefined()
    await say('Where to?')
    expect(rows(shown)).toEqual(['me: Plan my trip', 'Where to?'])
    expect(shown.cy().chats.unsent).toEqual([])
  })

  it('in a new chat is there after a restart, and is sent as it was', async () => {
    const store = createMemoryStore()
    const before = await refusedInNew(store)
    const { chatId } = before.cy()
    const { id } = before.cy().rows[0]!
    const shown = await again(before, store)
    expect(shown.cy()).toMatchObject({ chatId, status: 'ready', stale: null })
    expect(rows(shown)).toEqual(['me: Plan my trip (not_sent)'])
    await pass(SETTLED)
    expect(shown.cy()).toMatchObject({ chatId, status: 'ready', stale: null })

    delete server.fails.createChat
    await act(() => shown.cy().retry(id))
    expect(last()).toMatchObject({ chatId, request: { id } })
    await say('Where to?')
    expect(rows(shown)).toEqual(['me: Plan my trip', 'Where to?'])
    const after = await again(shown, store)
    expect(after.cy().chatId).toBe('new')
  })

  it('is there after a restart without a network', async () => {
    const store = createMemoryStore()
    const before = await refusedInNew(store)
    server.fails.getChats = OFFLINE
    server.fails.getChat = OFFLINE
    const shown = await again(before, store)
    await pass(SETTLED)
    expect(rows(shown)).toEqual(['me: Plan my trip (not_sent)'])
    expect(shown.cy()).toMatchObject({ status: 'ready', stale: 'offline', loadedAtMs: 0 })
  })

  it('was on its way when the app closed: the list tells whether it arrived', async () => {
    const store = createMemoryStore()
    const before = await open(server, store)
    await send(before, 'Free on Friday?')
    const { id, text } = last().request
    const shown = await again(before, store)
    expect(rows(shown).at(-1)).toBe('me: Free on Friday? (not_sent)')

    hold('new', { messages: [...NEW.messages, { id, role: 'user', text }] })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(rows(shown).at(-1)).toBe('me: Free on Friday?')
    expect(shown.cy().tail).toEqual({ how: 'unanswered', again: { id, text } })
  })

  it('is not sent again when a load shows meanwhile that it arrived', async () => {
    const store = createMemoryStore()
    const before = await open(server, store)
    await send(before, 'Free on Friday?')
    const { id } = last().request
    server.fails.getChat = OFFLINE
    const shown = await again(before, store)
    await pass(SETTLED)
    expect(rows(shown)).toEqual(['me: Free on Friday? (not_sent)'])

    let made!: () => void
    server.source.createChat.mockReturnValueOnce(
      new Promise((resolve) => {
        made = () => resolve({ ok: true, data: { chat: NEW } })
      }),
    )
    const sent = server.asked.length
    await act(() => shown.cy().retry(id))
    delete server.fails.getChat
    hold('new', {
      messages: [
        ...NEW.messages,
        { id, role: 'user', text: 'Free on Friday?' },
        { id: 'r', role: 'assistant', text: 'You are.' },
      ],
    })
    await act(() => shown.cy().refresh())
    await pass(10)
    await act(() => made())
    await pass(10)
    expect(rows(shown).slice(-2)).toEqual(['me: Free on Friday?', 'You are.'])
    expect(shown.cy().chats.unsent).toEqual([])
    expect(server.asked).toHaveLength(sent)
  })

  it('goes for good when it is deleted', async () => {
    const store = createMemoryStore()
    const before = await refusedInNew(store)
    await act(() => before.cy().remove(before.cy().rows[0]!.id))
    expect(rows(before)).toEqual([])
    const shown = await again(before, store)
    expect(shown.cy()).toMatchObject({ chatId: 'new', chats: { unsent: [], withUnsent: [] } })
  })

  it('is on the phone before it is on its way', async () => {
    const store = createMemoryStore()
    const setItem = jest.spyOn(store, 'setItem')
    const shown = await open(server, store)
    server.source.sendMessage.mockImplementationOnce(() => {
      expect(setItem.mock.calls.at(-1)![1]).toContain('Free on Friday?')
      return Promise.resolve({ ok: false, error: OFFLINE })
    })
    await send(shown, 'Free on Friday?')
    expect(server.source.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('leaves a reply that is still written on the screen, and looked after', async () => {
    const shown = await open()
    server.fails.sendMessage = OFFLINE
    await send(shown, 'first')
    delete server.fails.sendMessage
    hold('new', {
      messages: said('me: Am I free?', 'cy: Yes.', 'me: And then?'),
      replyPending: true,
    })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy()).toMatchObject({ tail: { how: 'looking' }, isAnswering: true })
    expect(rows(shown).slice(2)).toEqual(['me: first (not_sent)', 'me: And then?'])

    hold('new', {
      messages: said('me: Am I free?', 'cy: Yes.', 'me: And then?', 'cy: Lunch.'),
      replyPending: false,
    })
    await pass(LOOK + 10)
    expect(rows(shown).at(-1)).toBe('Lunch.')
    expect(shown.cy()).toMatchObject({ tail: null, isAnswering: false })
  })

  it('gets the reply by a pull when the phone stopped looking, and Send is free', async () => {
    const shown = await open()
    await send(shown, 'Free on Friday?')
    await say('You')
    const { id, text } = last().request
    server.fails.getChat = OFFLINE
    await act(() => last().end('lost'))
    await pass(SETTLED)
    expect(shown.cy()).toMatchObject({ isOver: true, isAnswering: true })

    delete server.fails.getChat
    const asked: ChatMessage = { id, role: 'user', text }
    const reply: ChatMessage = { id: 'r', role: 'assistant', text: 'You are.' }
    hold('new', { messages: [...NEW.messages, asked, reply] })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(rows(shown).slice(2)).toEqual(['me: Free on Friday?', 'You are.'])
    expect(shown.cy()).toMatchObject({ tail: null, isAnswering: false })
  })

  it('keeps its place with others, in the order typed', async () => {
    const shown = await open()
    server.fails.sendMessage = refused('unavailable')
    await send(shown, 'first')
    await send(shown, 'second')
    delete server.fails.sendMessage
    await send(shown, 'third')
    await say('Three.')
    const all = ['me: first (not_sent)', 'me: second (not_sent)', 'me: third', 'Three.']
    expect(rows(shown).slice(2)).toEqual(all)
  })

  it('goes on in a new chat when its own was deleted', async () => {
    const shown = await open()
    server.fails.sendMessage = { ...refused('not_found'), status: 404 }
    await send(shown, 'Free on Friday?')
    delete server.fails.sendMessage
    server.source.createChat.mockResolvedValueOnce({ ok: false, error: refused('not_saved') })
    const { id } = shown.cy().rows.at(-1)!
    await act(() => shown.cy().setDraft('Next one'))
    await act(() => shown.cy().retry(id))
    const { chatId } = shown.cy()
    expect(chatId).not.toBe('new')
    expect(last()).toMatchObject({ chatId, request: { id } })
    expect(shown.cy().draft).toBe('Next one')
  })

  it('is sent only once by two taps, and only one at a time', async () => {
    const shown = await open()
    server.fails.sendMessage = OFFLINE
    await send(shown, 'first')
    await send(shown, 'second')
    delete server.fails.sendMessage
    const [first, second] = shown.cy().rows.slice(2)
    await act(() => {
      shown.cy().retry(first!.id)
      shown.cy().retry(first!.id)
      shown.cy().retry(second!.id)
    })
    expect(server.asked).toHaveLength(1)
    await act(() => shown.cy().retry(second!.id))
    expect(server.asked).toHaveLength(1)
  })

  it('is for the account that wrote it, also after its sign-in ended by itself', async () => {
    const store = createMemoryStore()
    const before = await refusedInNew(store)
    await createKeptOutbox(store).putAside()
    await before.unmount()
    await createWeekCache(store, 'live').clear()
    account = 'another'
    const other = await open(server, store)
    expect(other.cy().chats.unsent).toEqual([])
    await other.unmount()

    account = 'own'
    const once = createMemoryStore()
    const mine = await refusedInNew(once)
    await createKeptOutbox(once).putAside()
    const shown = await again(mine, once)
    expect(shown.cy().chats.unsent).toHaveLength(1)
    // And it is kept with the new sign-in.
    expect((await again(shown, once)).cy().chats.unsent).toHaveLength(1)
  })

  it('goes when another account finds it', async () => {
    const store = createMemoryStore()
    const before = await refusedInNew(store)
    await before.unmount()
    await createWeekCache(store, 'live').clear()
    account = 'another'
    const shown = await open(server, store)
    expect(shown.cy().chats.unsent).toEqual([])
    expect(await createKeptOutbox(store).read()).toMatchObject({ outbox: [] })
  })
})

describe('looking for a reply whose connection was lost', () => {
  const asks = (): number => server.source.getChat.mock.calls.length

  async function lose(shown: Shown): Promise<string> {
    await send(shown, 'Free on Friday?')
    await say('You')
    const { id } = last().request
    hold('new', {
      replyPending: true,
      messages: [...NEW.messages, { id, role: 'user', text: 'Free on Friday?' }],
    })
    server.source.getChat.mockClear()
    await act(() => last().end('lost'))
    await pass(0)
    return id
  }
  const answer = (id: string, text: string): void =>
    hold('new', {
      replyPending: false,
      messages: [
        ...NEW.messages,
        { id, role: 'user', text: 'Free on Friday?' },
        { id: 'r', role: 'assistant', text },
      ],
    })

  it('reads the chat every few seconds until the reply is there, and never sends again', async () => {
    const shown = await open()
    const id = await lose(shown)
    expect(shown.cy()).toMatchObject({ tail: { how: 'looking' }, isAnswering: true, isOver: false })
    expect(asks()).toBe(1)
    await pass(LOOK)
    expect(asks()).toBe(2)

    answer(id, 'You are.')
    loads.getSchedule.mockClear()
    await pass(LOOK + 10)
    expect(rows(shown).slice(-2)).toEqual(['me: Free on Friday?', 'You are.'])
    expect(shown.cy()).toMatchObject({ tail: null, isAnswering: false })
    expect(loads.getSchedule).toHaveBeenCalled()
    const seen = asks()
    await pass(10 * LOOK)
    expect(asks()).toBe(seen)
    expect(server.asked).toHaveLength(1)
  })

  it('asks once by two taps', async () => {
    hold('new', { messages: said('me: Hi') })
    const shown = await open(server)
    await act(() => {
      shown.cy().askAgain()
      shown.cy().askAgain()
    })
    expect(server.asked).toHaveLength(1)
    expect(last().request.retry).toBe(true)
  })

  it('offers to ask again when the server has no reply and writes none', async () => {
    const shown = await open()
    const id = await lose(shown)
    hold('new', { replyPending: false })
    await pass(LOOK + 10)
    expect(shown.cy().tail).toEqual({
      how: 'unanswered',
      again: { id, text: 'Free on Friday?' },
    })
  })

  it('stops after a while, and looks again when asked', async () => {
    const shown = await open()
    const id = await lose(shown)
    await pass(80 * LOOK)
    expect(shown.cy()).toMatchObject({ isOver: true, tail: { how: 'looking' } })
    const seen = asks()
    expect(seen).toBeLessThan(80)
    await pass(10 * LOOK)
    expect(asks()).toBe(seen)

    answer(id, 'You are.')
    await act(() => shown.cy().lookAgain())
    await pass(10)
    expect(rows(shown).at(-1)).toBe('You are.')
  })

  it('stops at a load that fails, and looks again when the network or the app is back', async () => {
    const shown = await open()
    const id = await lose(shown)
    server.fails.getChat = OFFLINE
    await pass(LOOK)
    expect(shown.cy().isOver).toBe(true)

    await networkGoes(false)
    await networkGoes(true)
    await pass(0)
    expect(shown.cy().isOver).toBe(true)

    await appGoes('background')
    delete server.fails.getChat
    answer(id, 'You are.')
    await appGoes('active')
    await pass(10)
    expect(shown.cy()).toMatchObject({ isOver: false, tail: null })
    expect(rows(shown).at(-1)).toBe('You are.')
  })

  it('does not look while the app is away', async () => {
    const shown = await open()
    await lose(shown)
    await appGoes('background')
    const seen = asks()
    await pass(10 * LOOK)
    expect(asks()).toBe(seen)
  })

  it.each(['turn_in_flight', 'already_answered', 'already_stored'] as const)(
    'looks for it as well when the server says %s',
    async (code) => {
      const shown = await open()
      await send(shown, 'Free on Friday?')
      const { id } = last().request
      hold('new', {
        messages: [...NEW.messages, { id, role: 'user', text: 'Free on Friday?' }],
        replyPending: true,
      })
      await act(() => last().refuse(refused(code)))
      await pass(10)
      expect(shown.cy().tail).toEqual({ how: 'looking' })
      expect(rows(shown).at(-1)).toBe('me: Free on Friday?')
      answer(id, 'You are.')
      await pass(LOOK + 10)
      expect(rows(shown).at(-1)).toBe('You are.')
    },
  )

  it('looks for a reply that was being written when the chat was loaded', async () => {
    hold('new', { replyPending: true, messages: said('me: Am I free?') })
    const shown = await open()
    expect(shown.cy()).toMatchObject({ tail: { how: 'looking' }, isAnswering: true })
    hold('new', { replyPending: false, messages: said('me: Am I free?', 'cy: Yes.') })
    await pass(LOOK + 10)
    expect(rows(shown)).toEqual(['me: Am I free?', 'Yes.'])
  })

  it('looks only for the chat that is open', async () => {
    const shown = await open()
    const id = await lose(shown)
    await act(() => shown.cy().open('old'))
    await pass(10)
    const seen = asks()
    await pass(10 * LOOK)
    expect(asks()).toBe(seen)
    answer(id, 'You are.')
    await act(() => shown.cy().open('new'))
    await pass(10)
    expect(rows(shown).at(-1)).toBe('You are.')
  })

  it('goes on after a load of its own was taken over by another one', async () => {
    const shown = await open()
    const id = await lose(shown)
    let late = (): void => undefined
    server.source.getChat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          late = () => resolve({ ok: true, data: NEW })
        }),
    )
    await pass(LOOK)
    await act(() => shown.cy().refresh())
    answer(id, 'You are.')
    await act(() => late())
    await pass(LOOK + 10)
    expect(rows(shown).at(-1)).toBe('You are.')
  })
})

describe('Ask again while the chat loads', () => {
  const mine = (id: string, text: string): ChatMessage => ({ id, role: 'user', text })

  /** The next load of the open chat has what the server holds now, and lands when told to. */
  function slowLoad(): () => Promise<void> {
    const chat = server.chats.get('new')!
    let land = (): void => undefined
    server.source.getChat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          land = () => resolve({ ok: true, data: chat })
        }),
    )
    return async () => {
      await act(() => land())
      await pass(10)
    }
  }

  /** The load lands, and only then the server says that it has the older message. */
  async function overlap(shown: Shown, land: () => Promise<void>): Promise<void> {
    await act(() => shown.cy().askAgain())
    expect(last().request).toMatchObject({ id: 'm1', retry: true })
    await land()
    await act(() => last().refuse(refused('already_stored')))
    await pass(10)
  }

  async function expectSendWorks(shown: Shown): Promise<void> {
    expect(shown.cy()).toMatchObject({ tail: null, isAnswering: false })
    const before = server.asked.length
    await send(shown, 'And later?')
    expect(shown.cy().draft).toBe('')
    expect(server.asked).toHaveLength(before + 1)
    // It is on its way: a second tap brings no other one.
    await send(shown, 'Once more')
    expect(shown.cy().draft).toBe('Once more')
    expect(server.asked).toHaveLength(before + 1)
  }

  beforeEach(() => hold('new', { messages: [mine('m1', 'Am I free?')] }))

  it('leaves Send working when the load has a later message whose answer was lost', async () => {
    const shown = await open()
    await send(shown, 'And on Friday?')
    const { request, refuse } = last()
    hold('new', {
      messages: [
        mine('m1', 'Am I free?'),
        mine(request.id, request.text),
        { id: 'r2', role: 'assistant', text: 'Yes.' },
      ],
    })
    const land = slowLoad()
    await act(() => refuse(OFFLINE))
    await networkGoes(false)
    await networkGoes(true)
    await overlap(shown, land)
    await expectSendWorks(shown)
  })

  it('leaves Send working when the chat went on on the website', async () => {
    const shown = await open()
    hold('new', {
      messages: [
        mine('m1', 'Am I free?'),
        mine('w2', 'And on Friday?'),
        { id: 'r2', role: 'assistant', text: 'Yes.' },
      ],
    })
    const land = slowLoad()
    await act(() => shown.cy().refresh())
    await overlap(shown, land)
    await expectSendWorks(shown)
  })
})

describe('a card', () => {
  async function propose(shown: Shown): Promise<void> {
    await send(shown, 'Move my grocery run')
    await act(() => last().say({ type: 'card', card: MOVE_CARD }))
  }
  const state = ({ cy }: Shown): Cy['cards'][string] => cy().cards.k1!

  it('waits for the end of the reply, and then does what it says once', async () => {
    const shown = await open()
    await propose(shown)
    await act(() => shown.cy().confirm(MOVE_CARD))
    await act(() => shown.cy().decline(MOVE_CARD))
    expect(server.source.confirmCard).not.toHaveBeenCalled()
    expect(server.source.declineCard).not.toHaveBeenCalled()

    await act(() => last().end('done'))
    await pass(10)
    loads.getSchedule.mockClear()
    await act(() => {
      shown.cy().confirm(MOVE_CARD)
      shown.cy().confirm(MOVE_CARD)
      shown.cy().decline(MOVE_CARD)
    })
    await pass(10)
    expect(server.source.confirmCard.mock.calls).toEqual([
      ['new', { id: 'k1', kind: 'change_event', proposal: MOVE_CARD.proposal }],
    ])
    expect(server.source.declineCard).not.toHaveBeenCalled()
    expect(state(shown)).toMatchObject({ busy: false, outcome: 'done' })
    expect(loads.getSchedule).toHaveBeenCalled()

    // It stays as answered.
    await act(() => shown.cy().confirm(MOVE_CARD))
    expect(server.source.confirmCard).toHaveBeenCalledTimes(1)
  })

  async function proposed(): Promise<Shown> {
    const shown = await open()
    await propose(shown)
    await act(() => last().end('done'))
    await pass(10)
    return shown
  }

  it('without an answer is loaded again anyway, and the same tap helps', async () => {
    const shown = await proposed()
    server.fails.confirmCard = OFFLINE
    loads.getSchedule.mockClear()
    await act(() => shown.cy().confirm(MOVE_CARD))
    await pass(10)
    expect(state(shown)).toMatchObject({ busy: false, outcome: null, failure: OFFLINE })
    expect(loads.getSchedule).toHaveBeenCalled()

    delete server.fails.confirmCard
    server.cards.confirm = 'failed'
    await act(() => shown.cy().confirm(MOVE_CARD))
    expect(state(shown).outcome).toBe('failed')
    server.cards.confirm = 'done'
    await act(() => shown.cy().confirm(MOVE_CARD))
    expect(state(shown).outcome).toBe('done')
    const [first, ...others] = server.source.confirmCard.mock.calls
    for (const other of others) expect(other).toEqual(first)
  })

  it('is skipped, also when an earlier tap did so already', async () => {
    const shown = await proposed()
    server.cards.decline = 'lost'
    await act(() => shown.cy().decline(MOVE_CARD))
    expect(state(shown)).toMatchObject({
      how: 'decline',
      outcome: null,
      failure: { kind: 'server' },
    })
    server.fails.declineCard = refused('already_answered')
    await act(() => shown.cy().decline(MOVE_CARD))
    expect(state(shown)).toMatchObject({ outcome: 'skipped', failure: null })
    expect(server.source.declineCard.mock.calls[0]).toEqual([
      'new',
      { card: { id: 'k1', kind: 'change_event', proposal: MOVE_CARD.proposal }, timeZone: ZONE },
    ])
  })

  it('that was confirmed before is saved, also when it is skipped now', async () => {
    const shown = await proposed()
    server.fails.confirmCard = OFFLINE
    await act(() => shown.cy().confirm(MOVE_CARD))
    server.fails.declineCard = refused('already_stored')
    await act(() => shown.cy().decline(MOVE_CARD))
    expect(state(shown)).toMatchObject({ outcome: 'done', failure: null })
  })

  it('is not skipped when Cy stopped before the end', async () => {
    const shown = await proposed()
    server.cards.decline = 'failed'
    await act(() => shown.cy().decline(MOVE_CARD))
    expect(state(shown)).toMatchObject({ outcome: null, failure: { kind: 'cut_short' } })
  })

  it('that was skipped is loaded again as well', async () => {
    const shown = await proposed()
    server.source.getChat.mockClear()
    await act(() => shown.cy().decline(MOVE_CARD))
    await pass(10)
    expect(server.source.getChat).toHaveBeenCalledTimes(1)
  })

  it('on its way holds the next message until it has its answer', async () => {
    const shown = await proposed()
    let answer = (): void => undefined
    server.source.confirmCard.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ ok: true, data: 'done' })
        }),
    )
    const count = server.asked.length
    await act(() => shown.cy().setDraft('And then?'))
    // Two taps before the screen is drawn again.
    await act(() => {
      shown.cy().confirm(MOVE_CARD)
      shown.cy().send()
    })
    expect(shown.cy()).toMatchObject({ isCardBusy: true, draft: 'And then?' })
    await act(() => shown.cy().send())
    expect(server.asked).toHaveLength(count)

    await act(() => answer())
    await pass(10)
    expect(shown.cy().isCardBusy).toBe(false)
    await act(() => shown.cy().send())
    expect(server.asked).toHaveLength(count + 1)
  })

  it('that was skipped at once says so, and one refused for now says why', async () => {
    const shown = await proposed()
    server.fails.declineCard = refused('turn_in_flight')
    await act(() => shown.cy().decline(MOVE_CARD))
    expect(state(shown).failure).toEqual(refused('turn_in_flight'))
    delete server.fails.declineCard
    await act(() => shown.cy().decline(MOVE_CARD))
    expect(state(shown).outcome).toBe('skipped')
  })

  it('of an unknown kind is only read', async () => {
    const shown = await proposed()
    const other = { ...MOVE_CARD, id: 'k2', kind: 'other', proposal: null } as const
    await act(() => shown.cy().confirm(other))
    await act(() => shown.cy().decline({ ...other, kind: 'habit' }))
    expect(server.source.confirmCard).not.toHaveBeenCalled()
    expect(server.source.declineCard).not.toHaveBeenCalled()
  })
})

describe('the end of a sign-in', () => {
  it('takes chats, texts and a running reply with it', async () => {
    const before = await open()
    await act(() => before.cy().setDraft('Secret'))
    await act(() => before.cy().send())
    await say('Private')
    const { say: sayLate, end } = last()
    await before.unmount()

    const other = createFakeCy()
    const after = await open(other)
    await act(() => sayLate({ type: 'text', text: ' words' }))
    await act(() => end('lost'))
    await pass(10 * LOOK)
    expect(after.cy()).toMatchObject({ rows: [], draft: '', chats: { items: [] } })
    expect(other.source.getChat).not.toHaveBeenCalled()
  })

  it('stops looking', async () => {
    const shown = await open()
    await send(shown, 'Free?')
    hold('new', { replyPending: true })
    await act(() => last().end('lost'))
    await shown.unmount()
    server.source.getChat.mockClear()
    await pass(10 * LOOK)
    expect(server.source.getChat).not.toHaveBeenCalled()
  })
})

it('loads the chat again after its reply and after each card', async () => {
  server = createFakeCy()
  const shown = await open()
  await send(shown, 'Move it')
  await act(() => last().say({ type: 'card', card: MOVE_CARD }))
  await act(() => last().end('done'))
  await pass(10)
  expect(server.source.getChat).toHaveBeenCalledTimes(1)

  await act(() => shown.cy().confirm(MOVE_CARD))
  await pass(10)
  expect(server.source.getChat).toHaveBeenCalledTimes(2)
})
