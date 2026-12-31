/**
 * Thousands of short runs in random order against a model of the server. A failure prints the seed
 * and the steps. `OUTBOX_SEED=7 OUTBOX_RUNS=1` runs only that one.
 */
import { askedIn, rowsOf, settled, type Turn } from './chat-turns'
import type { Chat, ChatMessage } from './chat-types'
import { lastAbove, outboxAfter, type Outbox, type OutboxEvent, type Unsent } from './outbox'

const FIRST_SEED = Number(process.env.OUTBOX_SEED ?? 1)
const RUNS = Number(process.env.OUTBOX_RUNS ?? 4_000)
const STEPS = 40
const CHATS = ['a', 'b', 'c']
/** All that is refused before the message is stored. */
const REFUSALS = [
  ...['unauthorized', 'method_not_allowed', 'too_many_requests', 'server_error'],
  ...['invalid_request', 'not_found', 'out_of_tokens', 'website_only', 'unavailable'],
  ...['payload_too_large', 'unsupported_media_type', 'a_code_of_later'],
]

/** Mulberry32: the same numbers for the same seed. */
function randomFrom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

interface Flight {
  readonly chatId: string
  readonly id: string
  readonly text: string
  /** The phone still waits for its answer. */
  isHeard: boolean
}

/** Takes, refuses and answers messages in the order and with the codes of the real one. */
function createServer() {
  const chats = new Map<string, ChatMessage[]>()
  const runs = new Map<string, number>()
  let running: Flight | null = null
  let replies = 0
  return {
    chats,
    runs,
    running: () => running,
    create: (chatId: string) => void (chats.has(chatId) || chats.set(chatId, [])),
    has: (id: string) => [...chats.values()].some((all) => all.some((one) => one.id === id)),
    /** Null when the message was stored and Cy writes. */
    take(flight: Flight, refusal: string | null): string | null {
      const { chatId, id, text } = flight
      if (refusal !== null) return refusal
      const chat = chats.get(chatId)
      if (chat === undefined) return 'not_found'
      if (running !== null) {
        return running.chatId === chatId ? 'turn_in_flight' : 'turn_in_flight_elsewhere'
      }
      if (chat.some((message) => message.id === id)) return 'already_stored'
      chat.push({ id, role: 'user', text })
      runs.set(text, (runs.get(text) ?? 0) + 1)
      running = flight
      return null
    },
    finish(hasReply: boolean): Flight {
      const done = running!
      running = null
      const reply = { id: `r${(replies += 1)}`, role: 'assistant', text: 'Yes.' } as const
      if (hasReply) chats.get(done.chatId)!.push(reply)
      return done
    },
    list: (chatId: string): Chat => ({
      id: chatId,
      title: null,
      updatedAt: '',
      canSend: true,
      replyPending: running?.chatId === chatId,
      messages: [...(chats.get(chatId) ?? [])],
    }),
  }
}

function run(seed: number, steps: string[]): void {
  const random = randomFrom(seed)
  const below = (limit: number): number => Math.floor(random() * limit)
  const pick = <T>(all: readonly T[]): T => all[below(all.length)]!
  const server = createServer()

  let typed = 0
  /** Typed and not deleted, by whoever is signed in. */
  let wanted: { readonly id: string; readonly text: string; readonly chatId: string }[] = []
  let outbox: Outbox = []
  let stored: string | null = null
  let turns = new Map<string, readonly Turn[]>()
  let lists = new Map<string, Chat>()
  let onTheirWay: Chat[] = []
  /** Not at the server yet. */
  let flights: Flight[] = []
  /** The person's messages on the screen when this one was typed. */
  let aboveAt = new Map<string, readonly string[]>()

  const messagesOf = (chatId: string): readonly ChatMessage[] => lists.get(chatId)?.messages ?? []
  const turnsOf = (chatId: string): readonly Turn[] => turns.get(chatId) ?? []
  const rows = (chatId: string): ReturnType<typeof rowsOf> =>
    rowsOf(
      messagesOf(chatId),
      turnsOf(chatId),
      outbox.filter((one) => one.chatId === chatId),
    )
  const underWay = (): readonly Flight[] => {
    const running = server.running()
    return running === null ? flights : [...flights, running]
  }
  const isBusy = (chatId: string): boolean =>
    outbox.some((one) => one.chatId === chatId && one.state === 'sending') ||
    turnsOf(chatId).some(({ state }) => state === 'writing')

  function tell(event: OutboxEvent): void {
    outbox = outboxAfter(outbox, event)
    stored = outbox.length === 0 ? null : JSON.stringify(outbox)
  }
  function setTurn(chatId: string, turn: Turn): void {
    const others = turnsOf(chatId).filter(({ messageId }) => messageId !== turn.messageId)
    turns.set(chatId, [...others, turn])
  }
  function send({ chatId, id, text }: Unsent): void {
    // The app makes a chat that isn't there first.
    if (!server.chats.has(chatId)) {
      server.create(chatId)
      lists.set(chatId, server.list(chatId))
    }
    flights.push({ chatId, id, text, isHeard: true })
  }
  function hear({ chatId, id, text, isHeard }: Flight, code: string | null): void {
    if (!isHeard) return
    if (code !== null) tell({ type: 'failed', id, why: { kind: 'refused', code } })
    if (code !== null && outbox.some((one) => one.id === id)) return
    const above = askedIn(messagesOf(chatId), turnsOf(chatId))
    const state = code === null ? 'writing' : 'left'
    setTurn(chatId, { messageId: id, text, pieces: [], state, above })
    tell({ type: 'taken', id })
  }
  function lose(flight: Flight): void {
    if (!flight.isHeard) return
    flight.isHeard = false
    const turn = turnsOf(flight.chatId).find(({ messageId }) => messageId === flight.id)
    if (turn?.state === 'writing') setTurn(flight.chatId, { ...turn, state: 'left' })
    else tell({ type: 'failed', id: flight.id, why: { kind: 'offline' } })
  }
  function show(chat: Chat): void {
    lists.set(chat.id, chat)
    const ids = chat.messages.flatMap(({ id, role }) => (role === 'user' ? [id] : []))
    tell({ type: 'listed', chatId: chat.id, ids })
    turns.set(chat.id, settled(turnsOf(chat.id), chat))
  }
  /** All of one phone but what it stored. */
  function close(): void {
    for (const flight of underWay()) flight.isHeard = false
    turns = new Map()
    lists = new Map()
    onTheirWay = []
    aboveAt = new Map()
  }

  const actions: Readonly<Record<string, () => string | null>> = {
    type() {
      const chatId = pick(CHATS)
      if (isBusy(chatId)) return null
      const id = `m${(typed += 1)}`
      const text = `words ${typed}`
      const isLoaded = lists.has(chatId) || !server.chats.has(chatId)
      const seen = rows(chatId).flatMap((row) => ('text' in row ? [row.id] : []))
      if (isLoaded) aboveAt.set(id, seen)
      wanted.push({ id, text, chatId })
      tell({ type: 'typed', chatId, id, text, above: isLoaded ? lastAbove(seen) : null })
      send(outbox.at(-1)!)
      return `${id} in ${chatId}`
    },
    arrive() {
      if (flights.length === 0) return null
      const flight = pick(flights)
      const isLost = random() < 0.3
      const code = server.take(flight, random() < 0.3 ? pick(REFUSALS) : null)
      if (isLost) lose(flight)
      else hear(flight, code)
      flights = flights.filter((one) => one !== flight)
      return `${flight.id}: ${code ?? 'taken'}${isLost ? ', and the answer is lost' : ''}`
    },
    /** The phone gives up, and the request may still arrive. */
    giveUp() {
      const waiting = underWay().filter(({ isHeard }) => isHeard)
      if (waiting.length === 0) return null
      const flight = pick(waiting)
      lose(flight)
      if (random() < 0.5) flights = flights.filter((one) => one !== flight)
      return flight.id
    },
    finish() {
      if (server.running() === null) return null
      const hasReply = random() < 0.7
      const flight = server.finish(hasReply)
      const { chatId, id } = flight
      const turn = turnsOf(chatId).find(({ messageId }) => messageId === id)
      if (flight.isHeard) setTurn(chatId, { ...turn!, state: hasReply ? 'done' : 'failed' })
      return `${id}${hasReply ? '' : ' without a reply'}`
    },
    ask() {
      const chatId = pick(CHATS)
      if (!server.chats.has(chatId)) return null
      onTheirWay.push(server.list(chatId))
      return chatId
    },
    /** In any order, so also an old one after a newer one. */
    list() {
      if (onTheirWay.length === 0) return null
      const chat = pick(onTheirWay)
      onTheirWay = onTheirWay.filter((one) => one !== chat)
      show(chat)
      return `${chat.id} with ${chat.messages.map(({ id }) => id).join(' ')}`
    },
    retry() {
      const [one] = [...outbox].sort(() => random() - 0.5)
      if (one?.state !== 'not_sent' || isBusy(one.chatId)) return null
      tell({ type: 'retried', id: one.id })
      send(outbox.find(({ text }) => text === one.text)!)
      return one.id
    },
    delete() {
      const unsent = outbox.filter(({ state }) => state === 'not_sent')
      if (unsent.length === 0) return null
      const { id } = pick(unsent)
      tell({ type: 'deleted', id })
      wanted = wanted.filter((one) => one.id !== id)
      return id
    },
    restart() {
      close()
      const kept = stored === null ? [] : (JSON.parse(stored) as Outbox)
      outbox = []
      tell({ type: 'started', kept })
      return `with ${kept.map(({ id }) => id).join(' ')}`
    },
    signOut() {
      if (random() < 0.8) return null
      close()
      tell({ type: 'cleared', ids: outbox.map(({ id }) => id) })
      must(stored === null && outbox.length === 0, 'something is left after the sign-out')
      wanted = []
      return ''
    },
  }

  function check(isAllLoaded: boolean): void {
    for (const { id } of outbox)
      must(
        wanted.some((one) => one.id === id),
        `${id} came back`,
      )
    for (const { id, text, chatId } of wanted) {
      const isUnsent = outbox.some((one) => one.text === text)
      must(isUnsent || server.has(id), `${id} is lost`)
      const shown = CHATS.flatMap((chat) =>
        rows(chat).filter((row) => 'text' in row && row.text === text),
      ).length
      const isKnown =
        isUnsent || isAllLoaded || turnsOf(chatId).some(({ messageId }) => messageId === id)
      must(shown === 1 || (shown === 0 && !isKnown), `${id} is on the screen ${shown} times`)
    }
    for (const [text, times] of server.runs) must(times === 1, `"${text}" was answered twice`)
    for (const chatId of CHATS) checkOrder(chatId)
    if (isAllLoaded) must(!outbox.some(({ id }) => server.has(id)), 'one the server has is unsent')
  }

  function checkOrder(chatId: string): void {
    const asked = rows(chatId).flatMap((row) => ('text' in row ? [row] : []))
    const ids = asked.map(({ id }) => id)
    const listed = messagesOf(chatId).flatMap(({ id, role }) => (role === 'user' ? [id] : []))
    const drawn = ids.filter((id) => listed.includes(id))
    must(drawn.join() === listed.join(), "the server's order changed")
    const unsent = asked.flatMap(({ id, unsent: how }) => (how === undefined ? [] : [id]))
    const inOrder = [...unsent].sort((one, other) => numberOf(one) - numberOf(other))
    must(unsent.join() === inOrder.join(), 'the order typed changed')
    for (const id of unsent) {
      const above = aboveAt.get(id)
      if (above === undefined) continue
      const at = ids.indexOf(id)
      const last = Math.max(-1, ...above.map((one) => ids.indexOf(one)))
      must(last < at, `${id} went up`)
      if (last < 0 && above.length > 0) continue
      // What the server has between them came later.
      must(
        ids.slice(last + 1, at).every((one) => unsent.includes(one)),
        `${id} went down`,
      )
    }
  }

  const names = Object.keys(actions)
  const weights = [
    ...names,
    'type',
    'type',
    'arrive',
    'arrive',
    'arrive',
    'finish',
    'retry',
    'list',
  ]
  for (let step = 0; step < STEPS; step += 1) {
    const name = pick(weights)
    const what = actions[name]!()
    if (what === null) continue
    steps.push(`${name} ${what}`)
    check(false)
  }
  steps.push('everything arrives, and every chat is loaded')
  onTheirWay = []
  while (server.running() !== null) actions.finish!()
  while (flights.length > 0) {
    actions.arrive!()
    while (server.running() !== null) actions.finish!()
  }
  for (const chatId of CHATS) if (server.chats.has(chatId)) show(server.list(chatId))
  check(true)
}

function must(isSo: boolean, what: string): void {
  if (!isSo) throw new Error(what)
}

const numberOf = (id: string): number => Number(id.slice(1))

it(`keeps every message in one place, in any order of events (${String(RUNS)} runs)`, () => {
  for (let seed = FIRST_SEED; seed < FIRST_SEED + RUNS; seed += 1) {
    const steps: string[] = []
    try {
      run(seed, steps)
    } catch (error) {
      const how = steps.map((step, at) => `${String(at + 1)}. ${step}`).join('\n')
      throw new Error(`OUTBOX_SEED=${String(seed)}\n${how}\n\n${String(error)}`)
    }
  }
})
