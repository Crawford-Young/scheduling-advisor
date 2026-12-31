import { AccessibilityInfo, Linking, ScrollView } from 'react-native'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { WEBSITE_URL } from '@/config'
import { DataProvider } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import type { ApiFailure, CybondSource } from '@/data/source'
import { chatOf, createFakeCy, MOVE_CARD, said, type FakeCy } from '@/data/testing-cy'
import { describeStays, networkGoes, PHONE, PROFILE } from '@/data/testing-stays'
import type { Chat, ChatCard } from '@/pure/chat-types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { CyTab } from './CyTab'

let mockIds = 0
jest.mock('expo-crypto', () => ({ randomUUID: () => `id-${String((mockIds += 1))}` }))
let mockFocused = true
jest.mock('expo-router', () => ({
  router: { navigate: jest.fn() },
  useIsFocused: () => mockFocused,
}))

/** A Tuesday at noon. */
const NOW = Date.parse('2027-01-05T12:00:00.000Z')
const SECOND = 1_000
const LOOKS_END = 76 * 4 * SECOND
const SERVER: ApiFailure = { kind: 'server' }

jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: 'UTC', hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )
const toEnd = jest
  .spyOn(ScrollView.prototype as unknown as { scrollToEnd: () => void }, 'scrollToEnd')
  .mockReturnValue(undefined)
const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
const announce = jest
  .spyOn(AccessibilityInfo, 'announceForAccessibility')
  .mockReturnValue(undefined)

const NEW = chatOf('new', {
  updatedAt: '2027-01-05T10:00:00.000Z',
  messages: said('me: Am I free?', 'cy: **Yes.** See [the page](https://example.com/a).'),
})
const OLD = chatOf('old', {
  title: null,
  updatedAt: '2027-01-04T10:00:00.000Z',
  messages: said('me: Hi', 'cy: Hello.'),
})

describeStays({
  name: 'Cy',
  screen: <CyTab />,
  saved: {
    week: { timeZone: 'UTC', from: '2027-01-02', to: '2027-01-09', events: [], truncated: false },
    profile: PROFILE,
    chats: [NEW, OLD],
  },
  savedAtMs: NOW - 600_000,
  nowMs: NOW,
  stays: ['You: Am I free?'],
  freshWhen: [
    'only the week fails',
    'only the profile fails',
    'only the habits fail',
    'only the habits hang',
  ],
})

let server: FakeCy
const loads = {
  getProfile: () => Promise.resolve({ ok: true, data: PROFILE }),
  getSchedule: () => new Promise(() => undefined),
  getHabits: () => new Promise(() => undefined),
}

async function pass(ms: number): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

async function open(...chats: readonly Chat[]): Promise<void> {
  server = createFakeCy(...chats)
  await show()
}

async function show(
  mode: 'live' | 'demo' = 'live',
  store: KeyValueStore = createMemoryStore(),
): Promise<void> {
  const source = { ...loads, cy: server.source } as unknown as CybondSource
  await render(
    <SafeAreaProvider initialMetrics={PHONE}>
      <DataProvider mode={mode} makeSource={() => source} store={store}>
        <CyTab />
      </DataProvider>
    </SafeAreaProvider>,
  )
  await pass(10)
}

const button = (name: string | RegExp): ReturnType<typeof screen.getByRole> =>
  screen.getByRole('button', { name })
const pullDown = async (): Promise<void> => {
  const { refreshControl } = screen.getByTestId('cy-scroll').props as {
    readonly refreshControl: { readonly props: { readonly onRefresh: () => void } }
  }
  await act(async () => refreshControl.props.onRefresh())
}
const noButton = (name: string | RegExp): void =>
  expect(screen.queryByRole('button', { name })).toBeNull()
const box = (): ReturnType<typeof screen.getByLabelText> => screen.getByLabelText('Message to Cy')
const last = (): FakeCy['asked'][number] => server.asked.at(-1)!

async function press(name: string | RegExp): Promise<void> {
  await fireEvent.press(button(name))
  await pass(10)
}
async function send(text: string): Promise<void> {
  await fireEvent.changeText(box(), text)
  await press('Send')
}
/** A reply with this card, all of it there. */
async function showCard(over: Partial<ChatCard> = {}): Promise<void> {
  await open()
  await send('Move my groceries')
  await act(() => last().say({ type: 'card', card: { ...MOVE_CARD, ...over } }))
  await act(() => last().end('done'))
  await pass(10)
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  mockFocused = true
  useSession.setState({ mode: 'signed-in' })
  // Not all mocks: the listeners of the app's state hang on one.
  for (const mock of [openURL, announce, toEnd]) mock.mockClear()
})

describe('the open chat', () => {
  it('opens the newest chat with the words of both sides', async () => {
    await open(OLD, NEW)

    expect(screen.getByRole('header', { name: 'Cy' })).toBeOnTheScreen()
    expect(screen.getByLabelText('You: Am I free?')).toBeOnTheScreen()
    expect(screen.getByText('Yes.')).toBeOnTheScreen()
    expect(screen.getByLabelText('Cy')).toBeOnTheScreen()
  })

  it('opens an https link outside the app', async () => {
    openURL.mockRejectedValueOnce(new Error('No browser'))
    await open(NEW)
    await fireEvent.press(screen.getByRole('link', { name: 'the page' }))

    expect(openURL).toHaveBeenCalledWith('https://example.com/a')
  })

  it('greets in an empty chat, and a question to ask only fills the composer', async () => {
    await open()

    expect(screen.getByText('Ask me anything about your schedule.')).toBeOnTheScreen()
    await press('Plan my week')
    expect(box().props.value).toBe('Plan my week')
    expect(server.asked).toHaveLength(0)
  })

  it('offers what the made-up Cy knows in the demo', async () => {
    useSession.setState({ mode: 'demo' })
    server = createFakeCy()
    await show('demo')

    expect(button('Move my grocery run')).toBeOnTheScreen()
    expect(screen.getByText('Demo')).toBeOnTheScreen()
  })

  it('shows that it loads, and what to do when it did not', async () => {
    server = createFakeCy(NEW)
    server.source.getChats.mockReturnValue(new Promise(() => undefined))
    await show()
    expect(screen.getByRole('progressbar', { name: 'Loading your chat' })).toBeOnTheScreen()
    await screen.unmount()

    server = createFakeCy(NEW)
    server.fails.getChats = SERVER
    await show()
    await pass(5 * SECOND)
    expect(screen.getByText('Your chats did not load.')).toBeOnTheScreen()
    delete server.fails.getChats
    await press('Try again')
    expect(screen.getByLabelText('You: Am I free?')).toBeOnTheScreen()
  })

  it('says that it is offline with nothing loaded', async () => {
    server = createFakeCy(NEW)
    server.fails.getChats = { kind: 'offline' }
    await show()
    await pass(5 * SECOND)
    await act(() => networkGoes(true))

    expect(screen.getByText("You're offline and your chats aren't loaded yet.")).toBeOnTheScreen()
  })

  it('offers a new chat in place of one that is gone', async () => {
    await open(NEW, OLD)
    server.fails.getChat = { kind: 'refused', status: 404, code: 'not_found' }
    await press('Your chats')
    await press(/^Chat without a title/)
    await pass(5 * SECOND)

    expect(screen.getByText('This chat is gone. Start a new one.')).toBeOnTheScreen()
    await press('Start a new chat')
    expect(screen.getByText('Ask me anything about your schedule.')).toBeOnTheScreen()
  })
})

describe('the list of chats', () => {
  it('has the newest first, with title and day, and opens one', async () => {
    await open(OLD, NEW)
    await press('Your chats')

    expect(screen.getByRole('header', { name: 'Your chats' })).toBeOnTheScreen()
    expect(button(/^Chat new.*Today/)).toBeSelected()
    const other = button(/^Chat without a title/)
    expect(other).not.toBeSelected()
    expect(within(other).getByText('Monday, Jan 4')).toBeOnTheScreen()
    await press(/^Chat without a title/)
    expect(screen.queryByRole('header', { name: 'Your chats' })).toBeNull()
    expect(screen.getByLabelText('You: Hi')).toBeOnTheScreen()
  })

  it('says when there are none, and closes', async () => {
    await open()
    await press('Your chats')
    expect(screen.getByText('No chats yet.')).toBeOnTheScreen()
    await press('Close')
    expect(screen.queryByText('No chats yet.')).toBeNull()
  })

  it('is only over its own tab', async () => {
    await open(NEW)
    mockFocused = false
    await press('Your chats')
    expect(screen.queryByRole('header', { name: 'Your chats' })).toBeNull()
  })

  it('says how old it is when it did not load again', async () => {
    await open(NEW)
    server.fails.getChats = SERVER
    await press('Your chats')
    await pass(5 * SECOND)

    expect(screen.getAllByText(/loaded at 12:00 PM/i).length).toBeGreaterThan(0)
    expect(button(/^Chat new/)).toBeOnTheScreen()
  })

  it('says that it loads, then that it did not, and tries again', async () => {
    server = createFakeCy(NEW)
    server.source.getChats.mockReturnValueOnce(
      new Promise((done) => setTimeout(() => done({ ok: false, error: SERVER }), SECOND)),
    )
    server.fails.getChats = SERVER
    await show()
    await press('Your chats')
    expect(screen.getByRole('progressbar', { name: 'Loading your chats' })).toBeOnTheScreen()
    await pass(9 * SECOND)
    delete server.fails.getChats
    await fireEvent.press(screen.getAllByRole('button', { name: 'Try again' }).at(-1)!)
    await pass(10)
    expect(button(/^Chat new/)).toBeOnTheScreen()
  })
})

describe('sending', () => {
  it('sends, shows the reply as it comes, and tells a screen reader once it is whole', async () => {
    await open()
    expect(button('Send')).toBeDisabled()
    await send('What is on?')
    expect(last().request.text).toBe('What is on?')

    await act(() => last().say({ type: 'text', text: 'Only **les' }))
    expect(box().props.value).toBe('')
    expect(screen.getByLabelText('You: What is on?')).toBeOnTheScreen()
    expect(screen.getByText('Cy is writing.')).toBeOnTheScreen()
    await fireEvent.changeText(box(), 'And then?')
    expect(button('Send')).toBeDisabled()
    expect(announce).not.toHaveBeenCalled()

    await act(() => last().say({ type: 'text', text: 'sons**.' }))
    await act(() => last().end('done'))
    await pass(10)
    expect(screen.queryByText('Cy is writing.')).toBeNull()
    expect(button('Send')).toBeEnabled()
    expect(announce.mock.calls).toEqual([['Cy: Only lessons.']])
  })

  it('says below a message that it was not sent and why, and sends it again', async () => {
    await open()
    await send('Hi')
    expect(box().props.value).toBe('')
    expect(screen.getByText('Sending…')).toBeOnTheScreen()
    noButton(/^Delete/)
    const { id } = last().request
    await act(() => last().refuse({ kind: 'offline' }))

    expect(screen.getByLabelText('You: Hi')).toBeOnTheScreen()
    expect(screen.getByText("Not sent. You're offline.")).toBeOnTheScreen()
    await press('Try again, Hi')
    expect(last().request).toMatchObject({ id, text: 'Hi' })
    expect(screen.queryByText(/^Not sent/)).toBeNull()
  })

  it('keeps a message that was not sent over other chats and a restart, until Delete', async () => {
    const store = createMemoryStore()
    const long = 'Plan a long weekend with friends by the lake in June'
    server = createFakeCy(NEW, OLD)
    await show('live', store)
    server.fails.createChat = { kind: 'offline' }
    await press('New chat')
    await send(long)
    await press('Your chats')
    await press(/^Chat new/)
    expect(screen.queryByText(/^Not sent/)).toBeNull()
    await pass(SECOND) // An iPhone needs a moment between two sheets.
    await press('Your chats')
    await press(/Has a message that was not sent/)
    expect(screen.getByText("Not sent. You're offline.")).toBeOnTheScreen()

    await cleanup()
    server.fails.getChats = { kind: 'offline' }
    await show('live', store)
    await pass(5 * SECOND)
    expect(screen.getByText("Not sent. You're offline.")).toBeOnTheScreen()
    // Opening the list loads it once more.
    await press('Your chats')
    await pass(5 * SECOND)
    expect(screen.getByText('Your chats did not load.')).toBeOnTheScreen()
    await press(/Has a message that was not sent/)
    await press('Delete, Plan a long weekend with friends by the...')
    expect(screen.queryByLabelText(`You: ${long}`)).toBeNull()
    expect(screen.getByText('Ask me anything about your schedule.')).toBeOnTheScreen()
  })

  it('shows a message that was not sent in a chat that is not loaded', async () => {
    const store = createMemoryStore()
    server = createFakeCy(NEW)
    await show('live', store)
    server.fails.sendMessage = { kind: 'offline' }
    await send('Hi')
    await cleanup()
    server.fails.getChat = { kind: 'offline' }
    await show('live', store)
    await pass(5 * SECOND)
    expect(screen.getByText("Not sent. You're offline.")).toBeOnTheScreen()
    expect(screen.getByText("You're offline and this chat isn't loaded yet.")).toBeOnTheScreen()
    delete server.fails.getChat
    await press('Load again')
    expect(screen.getByLabelText('You: Am I free?')).toBeOnTheScreen()
    expect(screen.getByText("Not sent. You're offline.")).toBeOnTheScreen()
  })

  it('still says that Cy answers, below what the server has', async () => {
    server = createFakeCy(NEW)
    server.fails.sendMessage = { kind: 'offline' }
    await show()
    await send('Hi')
    const messages = said('me: Am I free?', 'cy: Yes.', 'me: And then?')
    server.chats.set('new', { ...NEW, messages, replyPending: true })
    await pullDown()
    await pass(10)
    expect(screen.getByText('Cy is still answering.')).toBeOnTheScreen()
    expect(screen.getByText("Not sent. You're offline.")).toBeOnTheScreen()
    expect(button('Try again, Hi')).toBeDisabled()
    expect(button('Delete, Hi')).toBeEnabled()
  })

  it('keeps what is typed while no chat is loaded', async () => {
    server = createFakeCy(NEW)
    server.fails.getChats = { kind: 'offline' }
    await show()
    await fireEvent.changeText(box(), 'Typed early')
    await pass(5 * SECOND)
    expect(box().props.value).toBe('Typed early')
    expect(button('Send')).toBeDisabled()
    delete server.fails.getChats
    await press('Try again')
    expect(box().props.value).toBe('Typed early')
    expect(button('Send')).toBeEnabled()
  })

  it('leaves a refused message where it was sent, and reads out the reply to the next', async () => {
    await open()
    await send('First')
    await act(() => last().end('refused'))
    await pass(10)
    await send('Second')
    await act(() => last().say({ type: 'text', text: 'Two.' }))
    const { chatId, request } = last()
    const messages = [
      { id: request.id, role: 'user', text: 'Second' },
      { id: 'r', role: 'assistant', text: 'Two.' },
    ] as const
    server.chats.set(chatId, chatOf(chatId, { messages }))
    await act(() => last().end('done'))
    await pass(10)

    const shown = screen
      .getAllByText(/^(First|Second|Two\.|Cy can't answer this.*)$/)
      .map(({ props }) => String(props.accessibilityLabel ?? 'words'))
    expect(shown[0]).toBe('You: First')
    noButton(/again/)
    expect(announce.mock.calls).toEqual([['Cy: Two.']])
  })

  it('offers to look again when the reply did not come for long', async () => {
    await open()
    await send('Hi')
    await act(() => last().say({ type: 'text', text: 'We' }))
    const { chatId } = last()
    server.chats.set(chatId, chatOf(chatId, { replyPending: true, messages: said('me: Hi') }))
    await act(() => last().end('lost'))
    await pass(10)
    expect(screen.getByText('Cy is still answering.')).toBeOnTheScreen()
    noButton('Look again')

    await pass(LOOKS_END)
    expect(screen.getByText("Cy's answer isn't here yet.")).toBeOnTheScreen()
    await press('Look again')
    expect(server.asked).toHaveLength(1)
    expect(screen.getByText('Cy is still answering.')).toBeOnTheScreen()
  })

  it('sends the same message again for a reply that failed', async () => {
    await open()
    await send('Hi')
    const { id } = last().request
    await act(() => last().say({ type: 'text', text: 'We' }))
    await act(() => last().end('failed'))
    await pass(10)
    expect(screen.getByText("Cy couldn't answer.")).toBeOnTheScreen()
    await press('Ask again')
    expect(last().request).toMatchObject({ id, text: 'Hi' })
  })

  it('says that Cy was not asked again without a network', async () => {
    await open({ ...NEW, messages: said('me: Hi') })
    await press('Ask again')
    await act(() => last().refuse({ kind: 'offline' }))
    await pass(10)
    expect(screen.getByText("You're offline, so Cy wasn't asked again.")).toBeOnTheScreen()
    expect(button('Ask again')).toBeEnabled()
    expect(screen.queryByText(/^Not sent/)).toBeNull()
  })

  it('does not offer to ask again where the server would say the same', async () => {
    await open({ ...NEW, messages: said('me: Hi') })
    server.fails.sendMessage = { kind: 'refused', status: 409, code: 'website_only' }
    await press('Ask again')
    noButton('Ask again')
  })

  it('leads to the website for a chat that goes on there', async () => {
    await open({ ...NEW, canSend: false })
    expect(screen.queryByLabelText('Message to Cy')).toBeNull()
    await press('Open on the website')
    expect(openURL).toHaveBeenCalledWith(WEBSITE_URL)
  })
})

describe('the end of the conversation', () => {
  const list = (): ReturnType<typeof screen.getByTestId> => screen.getByTestId('cy-scroll')
  const scrollTo = (y: number): Promise<unknown> =>
    fireEvent.scroll(list(), {
      nativeEvent: {
        contentOffset: { x: 0, y },
        contentSize: { width: 390, height: 1000 },
        layoutMeasurement: { width: 390, height: 400 },
      },
    })
  const grow = (): Promise<unknown> => fireEvent(list(), 'contentSizeChange', 390, 1100)

  it('stays in view, but never pulls down a person who scrolled up', async () => {
    await open(NEW)
    toEnd.mockClear()
    await grow()
    expect(toEnd).toHaveBeenCalledTimes(1)
    await scrollTo(200)
    await grow()
    expect(toEnd).toHaveBeenCalledTimes(1)
    await scrollTo(550)
    await grow()
    expect(toEnd).toHaveBeenCalledTimes(2)
  })

  it('comes into view for an own message', async () => {
    await open(NEW)
    await scrollTo(200)
    toEnd.mockClear()
    await send('And now?')
    await act(() => last().say({ type: 'text', text: 'Yes' }))
    expect(toEnd).toHaveBeenCalled()
  })
})

describe('a card', () => {
  it('shows what it was and what it will be, and says once it is moved', async () => {
    await showCard()
    expect(screen.getByText('Friday, 5:00 PM')).toBeOnTheScreen()
    expect(screen.getByText('To Saturday, 5:00 PM')).toBeOnTheScreen()
    await press('Move, Grocery run')

    expect(server.source.confirmCard).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Moved')).toBeOnTheScreen()
    noButton(/Grocery run/)
  })

  it('is skipped with the X', async () => {
    await showCard()
    await press('Skip, Grocery run')
    expect(server.source.declineCard).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Skipped')).toBeOnTheScreen()
  })

  it('waits until the reply is whole', async () => {
    await open()
    await send('Move it')
    await act(() => last().say({ type: 'card', card: MOVE_CARD }))
    expect(button('Move, Grocery run')).toBeDisabled()
    expect(button('Skip, Grocery run')).toBeDisabled()
    expect(screen.queryByText('Moving…')).toBeNull()
  })

  it('is busy while it runs', async () => {
    await showCard()
    server.source.confirmCard.mockReturnValue(new Promise(() => undefined))
    await press('Move, Grocery run')
    expect(button('Move, Grocery run')).toBeBusy()
    expect(button('Skip, Grocery run')).toBeDisabled()
    expect(screen.getByText('Moving…')).toBeOnTheScreen()
  })

  it('says that it is being skipped, too', async () => {
    await showCard()
    server.source.declineCard.mockReturnValue(new Promise(() => undefined))
    await press('Skip, Grocery run')
    expect(button('Skip, Grocery run')).toBeBusy()
    expect(screen.getByText('Skipping…')).toBeOnTheScreen()
  })

  it('holds every way to send while it runs', async () => {
    await showCard()
    server.source.confirmCard.mockReturnValue(new Promise(() => undefined))
    await send('And then?')
    await act(() => last().refuse(SERVER))
    await pass(10)
    await press('Move, Grocery run')
    expect(button('Send')).toBeDisabled()
    expect(button('Try again, And then?')).toBeDisabled()
  })

  it('holds asking for a missing reply while it runs', async () => {
    await showCard()
    server.source.confirmCard.mockReturnValue(new Promise(() => undefined))
    await send('And then?')
    await act(() => last().end('failed'))
    await pass(10)
    await press('Move, Grocery run')
    expect(button('Ask again')).toBeDisabled()
  })

  it('offers no second try where the server would say the same', async () => {
    await showCard()
    server.fails.confirmCard = { kind: 'refused', status: 409, code: 'website_only' }
    await press('Move, Grocery run')
    expect(screen.getByText('This chat goes on on the website.')).toBeOnTheScreen()
    noButton(/Grocery run/)
    await press('Open on the website')
    expect(openURL).toHaveBeenCalledWith(WEBSITE_URL)
  })

  it('says that it was not skipped when Cy stopped early', async () => {
    await showCard()
    server.cards.decline = 'failed'
    await press('Skip, Grocery run')
    expect(screen.getByText(/^Cy stopped early, so this may not be skipped/)).toBeOnTheScreen()
    expect(button('Try again, Grocery run')).toBeEnabled()
  })

  it('that was confirmed before says so, and not that it was skipped', async () => {
    await showCard()
    server.fails.declineCard = { kind: 'refused', status: 409, code: 'already_stored' }
    await press('Skip, Grocery run')
    expect(screen.getByText('Moved')).toBeOnTheScreen()
    expect(screen.queryByText('Skipped')).toBeNull()
  })

  it.each(['Move', 'Skip'] as const)('repeats the same %s after no answer', async (word) => {
    await showCard()
    const call = word === 'Move' ? 'confirmCard' : 'declineCard'
    server.source[call].mockResolvedValueOnce({ ok: false, error: SERVER })
    await press(`${word}, Grocery run`)
    expect(screen.getByText('No answer. Try again.')).toBeOnTheScreen()
    noButton(/^(Move|Skip),/)
    await press('Try again, Grocery run')
    const { calls } = server.source[call].mock
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
  })

  it('says in one line why it was refused, with nothing to repeat', async () => {
    await showCard()
    server.cards.confirm = 'changed'
    await press('Move, Grocery run')
    expect(screen.getByText(/^This event changed in the meantime/)).toBeOnTheScreen()
    noButton(/Grocery run/)
  })

  it('looks like deleting before the tap, and shows its notes', async () => {
    await showCard({ action: 'delete', lines: [], notes: ["This can't be undone."] })
    expect(screen.getByText(/^Delete/).props.className).toContain('text-destructive-text')
    expect(button('Delete, Grocery run')).toBeOnTheScreen()
    expect(screen.getByText("This can't be undone.")).toBeOnTheScreen()
    await press('Delete, Grocery run')
    expect(screen.getByText('Deleted')).toBeOnTheScreen()
  })

  it('shows one this version does not know, and leads only to the website', async () => {
    await showCard({ kind: 'other' })
    expect(screen.getByText('Grocery run')).toBeOnTheScreen()
    noButton(/^Skip/)
    await press('Open on the website')
    expect(openURL).toHaveBeenCalledWith(WEBSITE_URL)
  })

  it('keeps the line of a card from an older chat', async () => {
    await open(chatOf('new', { messages: said('me: Move it', 'cy: Proposed: Grocery run') }))
    expect(screen.getByText(/Proposed: Grocery run/)).toBeOnTheScreen()
  })
})
