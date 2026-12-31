import { act, cleanup, renderHook } from '@testing-library/react-native'
import type { ReactElement, ReactNode } from 'react'

import type { Chat, ChatMessage } from '@/pure/chat-types'
import { createMemoryStore } from '@/storage/key-value'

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

async function open(from: FakeCy = server): Promise<Shown> {
  const source = {
    ...loads,
    getProfile: () => Promise.resolve({ ok: true, data: PROFILE }),
    cy: from.source,
  } as unknown as CybondSource
  const store = createMemoryStore()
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
      ? `me: ${row.text}${row.how === undefined ? '' : ` (${row.how})`}`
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
  it('keeps the text until Cy has it, and shows the reply as it comes', async () => {
    const shown = await open()
    await send(shown, ' Free on Friday? ')
    expect(shown.cy()).toMatchObject({
      isSending: true,
      isAnswering: true,
      draft: ' Free on Friday? ',
    })
    const { chatId, request, end } = last()
    expect(chatId).toBe('new')
    expect(request).toEqual({
      id: expect.stringMatching(/^id-/) as string,
      text: 'Free on Friday?',
      timeZone: ZONE,
    })

    await act(() => last().say({ type: 'waiting' }))
    expect(shown.cy()).toMatchObject({ isSending: false, isAnswering: true, draft: '' })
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

  it('keeps the text and says why when no chat could be made', async () => {
    const shown = await open()
    await act(() => shown.cy().startNew())
    server.fails.createChat = OFFLINE
    await send(shown, 'Hello')
    expect(shown.cy()).toMatchObject({
      draft: 'Hello',
      isSending: false,
      problem: { text: "You're offline. Your message is still here.", again: true },
    })
  })

  it('sends the same id and text again, and another id for other words', async () => {
    const shown = await open()
    server.fails.sendMessage = OFFLINE
    await send(shown, 'Free on Friday?')
    expect(shown.cy().problem?.again).toBe(true)
    await act(() => shown.cy().tryAgain())
    await act(() => shown.cy().send())
    await act(() => shown.cy().setDraft('Free on Sunday?'))
    // What went wrong was about the other text.
    expect(shown.cy().problem).toBeNull()
    await act(() => shown.cy().send())

    const sent = server.source.sendMessage.mock.calls.map(([, { id, text }]) => `${id} ${text}`)
    expect(sent).toHaveLength(4)
    expect(new Set(sent.slice(0, 3)).size).toBe(1)
    expect(sent[3]).not.toContain(server.source.sendMessage.mock.calls[0]![1].id)
    expect(shown.cy().draft).toBe('Free on Sunday?')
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
    expect(rows(shown).slice(2)).toEqual(['me: first (refused)', 'me: second', 'Answer two.'])
    expect(shown.cy().tail).toBeNull()
    const count = server.asked.length
    await act(() => shown.cy().tryAgain())
    expect(server.asked).toHaveLength(count)
  })

  it('stays above it when another reply was running, and no Try again is left', async () => {
    const shown = await open()
    await send(shown, 'first')
    await act(() => last().refuse(refused('turn_in_flight')))
    await pass(10)
    expect(shown.cy().tail).toMatchObject({ how: 'unanswered', again: { text: 'first' } })

    await answerNext(shown, 'second')
    expect(rows(shown).slice(2)).toEqual(['me: first (passed)', 'me: second', 'Answer two.'])
    expect(shown.cy().tail).toBeNull()
  })

  it('is below the message from elsewhere that kept it from being answered', async () => {
    const shown = await open()
    await send(shown, 'first')
    const elsewhere = [...NEW.messages, ...said('me: On the website', 'cy: Fine.')].map(
      (message, at) => ({ ...message, id: `e${String(at)}` }),
    )
    hold('new', { messages: elsewhere })
    await act(() => last().refuse(refused('turn_in_flight')))
    await pass(10)
    expect(rows(shown).slice(2)).toEqual(['me: On the website', 'Fine.', 'me: first'])
    expect(shown.cy().tail).toMatchObject({ how: 'unanswered', again: { text: 'first' } })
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
      await act(() => shown.cy().tryAgain())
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
      await act(() => shown.cy().tryAgain())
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
    await act(() => shown.cy().tryAgain())
    expect(shown.cy()).toMatchObject({ tail: null, draft: '', isAnswering: false })
    expect(shown.cy().problem?.text).toContain('out of tokens')
    await act(() => shown.cy().tryAgain())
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
      await act(() => shown.cy().tryAgain())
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

  it('leaves the composer once the chat is loaded, which happens right away', async () => {
    const shown = await open()
    await send(shown, ' Free on Friday? ')
    const { id } = last().request
    hold('new', { messages: listed(id, REPLY) })
    loads.getSchedule.mockClear()
    await act(() => last().refuse(OFFLINE))
    await pass(10)
    expect(shown.cy()).toMatchObject({ draft: '', problem: null, tail: null })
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
    expect(shown.cy()).toMatchObject({ draft: 'Free on Friday?', problem: { again: true } })

    hold('new', { messages: listed(id), replyPending: true })
    await networkGoes(true)
    await pass(10)
    expect(shown.cy()).toMatchObject({ draft: '', problem: null, tail: { how: 'looking' } })
    hold('new', { messages: listed(id, REPLY), replyPending: false })
    await pass(LOOK + 10)
    expect(rows(shown).at(-1)).toBe('You are.')
  })

  it('leaves other words that were typed since', async () => {
    const shown = await open()
    server.fails.getChat = OFFLINE
    await send(shown, 'Free on Friday?')
    const { id } = last().request
    await act(() => last().refuse(OFFLINE))
    await act(() => shown.cy().setDraft('Free on Sunday?'))
    await pass(SETTLED)
    delete server.fails.getChat
    hold('new', { messages: listed(id, REPLY) })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy().draft).toBe('Free on Sunday?')
    await act(() => shown.cy().setDraft('Free on Friday?'))
    expect(shown.cy().problem).toBeNull()
    await act(() => shown.cy().send())
    expect(last().request.id).not.toBe(id)
  })

  it('keeps its words and the reason when the chat does not list it', async () => {
    const shown = await open()
    await send(shown, 'Free on Friday?')
    await act(() => last().refuse(OFFLINE))
    await pass(10)
    expect(shown.cy()).toMatchObject({ draft: 'Free on Friday?', problem: { again: true } })
  })

  it('also when it was asked for again: only a reply says that it arrived', async () => {
    hold('new', { messages: said('me: Am I free?') })
    const shown = await open()
    await act(() => shown.cy().setDraft('Next one'))
    await act(() => shown.cy().tryAgain())
    await act(() => last().refuse(OFFLINE))
    await pass(10)
    expect(shown.cy().problem?.again).toBe(true)

    hold('new', { messages: said('me: Am I free?', 'cy: Yes.') })
    await act(() => shown.cy().refresh())
    await pass(10)
    expect(shown.cy()).toMatchObject({ problem: null, tail: null, draft: 'Next one' })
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
      expect(shown.cy()).toMatchObject({ draft: '', tail: { how: 'looking' }, problem: null })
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
    expect(shown.cy()).toMatchObject({ isCardBusy: true, draft: 'And then?', isSending: false })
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
