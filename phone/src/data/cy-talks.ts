/**
 * What is said to Cy, by chat. A message is in the outbox, which is kept on the phone, until the
 * server has it. From then on it is the chat's: loaded by the queries, and until that shows it, a
 * turn in memory.
 */
import { hashKey, onlineManager, type QueryClient } from '@tanstack/react-query'
import * as Crypto from 'expo-crypto'
import { createStore, type StoreApi } from 'zustand/vanilla'

import { askedIn, settled, withLine, type Piece, type Turn } from '@/pure/chat-turns'
import type { CardOutcome, Chat, ChatCard } from '@/pure/chat-types'
import { CUT_SHORT, type Failure } from '@/pure/cy-text'
import { lastAbove, outboxAfter, type Outbox, type OutboxEvent, type Unsent } from '@/pure/outbox'
import type { KeptOutbox } from '@/storage/kept-outbox'
import type { CacheMode } from '@/storage/week-cache'

import { showAnswered } from './check-in-changes'
import type { AnsweredCard } from './cy-source'
import { chatKey, chatQuery, chatsKey, LoadError } from './queries'
import type { ApiFailure, CybondSource } from './source'

/** Nobody knows whether the message arrived. */
const UNSURE: readonly ApiFailure['kind'][] = ['offline', 'server', 'unreadable']
/** The server has done what it was asked for already. */
const HAS_IT: readonly (string | undefined)[] = ['already_answered', 'already_stored']
/** Replies of which nothing is kept. */
const DROPPED: readonly Turn['state'][] = ['refused', 'cut_off', 'failed']

export interface Talk {
  /** Typed and not sent off. */
  readonly draft: string
  readonly turns: readonly Turn[]
  /** The phone stopped looking for a reply that is still missing. */
  readonly isOver: boolean
}

/** Holds what is typed while nobody knows which chat is the newest. */
export const NO_CHAT = ''
export const NO_TALK: Talk = { draft: '', turns: [], isOver: false }

/** What the last tap on a card came to. */
export interface CardState {
  readonly how: 'confirm' | 'decline'
  readonly busy: boolean
  readonly outcome: CardOutcome | 'skipped' | null
  /** No answer: the same tap again is safe. */
  readonly failure: Failure | null
}

export interface Talks {
  /** Null until a person chose a chat. */
  readonly chosen: string | null
  /** The next new chat. The server doesn't know it before the first message. */
  readonly newId: string
  readonly talks: Readonly<Record<string, Talk>>
  /** Every message of every chat that the server doesn't have. */
  readonly outbox: Outbox
  /** What an earlier run of the app kept is in the outbox. */
  readonly isRead: boolean
  /** Chats that have a message only here: the server doesn't know them yet. */
  readonly unmade: readonly string[]
  readonly cards: Readonly<Record<string, CardState>>
}

/** A card was tapped, and what came of it isn't known yet. */
export const isCardBusy = ({ cards }: Talks): boolean =>
  Object.values(cards).some(({ busy }) => busy)

/** Where to ask: another day or zone brings another source. */
export interface Place {
  readonly source: CybondSource
  readonly timeZone: string
}

export interface Asked {
  readonly id: string
  readonly text: string
}

export interface CyTalks {
  readonly store: StoreApi<Talks>
  readonly open: (chatId: string) => void
  readonly startNew: () => void
  readonly change: (chatId: string, part: Partial<Talk>) => void
  /** Moves what was typed before any chat was there into this one. */
  readonly takeEarly: (chatId: string) => void
  /** Reads what was kept, and hears of every load of a chat. Answers how to stop. */
  readonly start: () => () => void
  /** Whose sign-in this is: what another account left is not theirs. */
  readonly knownAs: (account: string) => Promise<void>
  readonly send: (place: Place, chatId: string, text: string) => Promise<void>
  /** Sends a message of the outbox as it was. The server tells if it has it. */
  readonly retry: (place: Place, id: string) => Promise<void>
  readonly remove: (id: string) => void
  /** The server doesn't know this chat: the next message makes it. */
  readonly unmake: (chatId: string) => void
  /** Asks for a reply to a message the server has. */
  readonly askAgain: (place: Place, chatId: string, asked: Asked) => Promise<void>
  /** Loads the chat once, to see whether the missing reply is there. */
  readonly look: (source: CybondSource, chatId: string) => Promise<'found' | 'pending' | 'failed'>
  readonly answerCard: (
    place: Place,
    chatId: string,
    card: ChatCard,
    how: CardState['how'],
  ) => Promise<void>
}

/** `kept`: null keeps nothing, as in the demo. */
export function createCyTalks(
  client: QueryClient,
  mode: CacheMode,
  kept: KeptOutbox | null,
): CyTalks {
  const store = createStore<Talks>(() => ({
    chosen: null,
    newId: Crypto.randomUUID(),
    talks: {},
    outbox: [],
    isRead: kept === null,
    unmade: [],
    cards: {},
  }))
  const talkOf = (chatId: string): Talk => store.getState().talks[chatId] ?? NO_TALK
  const loaded = (chatId: string): Chat | undefined => client.getQueryData(chatKey(mode, chatId))
  const unsentOf = (id: string): Unsent | undefined =>
    store.getState().outbox.find((one) => one.id === id)

  /** Whose the outbox is, once somebody said so. */
  let account: string | null = null
  let reading: Promise<void> | null = null
  /** One at a time, and none before what is there was read. */
  let saving: Promise<unknown> = Promise.resolve()

  /** The only way to change the outbox: what it holds is on the phone right after. */
  function tell(event: OutboxEvent, others: Partial<Talks> = {}): void {
    const { outbox: before } = store.getState()
    const outbox = outboxAfter(before, event)
    store.setState({ ...others, outbox })
    if (kept === null) return
    if (JSON.stringify(outbox) === JSON.stringify(before)) return
    const read = readKept(kept)
    saving = Promise.all([saving, read]).then(() =>
      kept.save({ account, outbox: store.getState().outbox }),
    )
  }

  function readKept(from: KeptOutbox): Promise<void> {
    reading ??= from.read().then((before) => {
      account ??= before.account
      store.setState({ isRead: true })
      if (before.outbox.length > 0) add(before.outbox)
    })
    return reading
  }

  function add(outbox: Outbox): void {
    tell({ type: 'started', kept: outbox })
    for (const chatId of new Set(outbox.map((one) => one.chatId))) {
      const chat = loaded(chatId)
      if (chat !== undefined) heard(chatId, chat)
    }
  }

  function change(chatId: string, part: Partial<Talk>): void {
    const talk = { ...talkOf(chatId), ...part }
    store.setState(({ talks }) => ({ talks: { ...talks, [chatId]: talk } }))
  }

  function changeCard(cardId: string, state: CardState): void {
    store.setState(({ cards }) => ({ cards: { ...cards, [cardId]: state } }))
  }

  /** The server is the truth: whatever Cy may have changed is loaded again. */
  function reload(chatId: string): void {
    void client.invalidateQueries({ queryKey: chatKey(mode, chatId) })
    reloadOthers()
  }
  function reloadOthers(): void {
    void client.invalidateQueries({ queryKey: chatsKey(mode) })
    void showAnswered(client, mode, [])
  }
  /** Nobody knows what the server has. Without a network it loads as soon as there is one. */
  function reloadIfUnsure(chatId: string, { kind, code }: ApiFailure): void {
    // The turn that runs in this chat may be the one of this very message.
    if (!UNSURE.includes(kind) && code !== 'turn_in_flight') return
    const refetchType = onlineManager.isOnline() ? 'active' : 'none'
    void client.invalidateQueries({ queryKey: chatKey(mode, chatId), refetchType })
  }

  /** What a load tells: messages that arrived all the same, and replies that were waited for. */
  function heard(chatId: string, chat: Chat): void {
    const { outbox: before } = store.getState()
    const ids = chat.messages.flatMap(({ id, role }) => (role === 'user' ? [id] : []))
    tell({ type: 'listed', chatId, ids })
    const { turns } = talkOf(chatId)
    const now = settled(turns, chat)
    const isSettled = now.some((turn, at) => turn !== turns[at])
    if (isSettled) change(chatId, { turns: now })
    if (isSettled || store.getState().outbox.length < before.length) reloadOthers()
  }

  function setTurn(chatId: string, turn: Turn): void {
    const others = talkOf(chatId).turns.filter(({ messageId }) => messageId !== turn.messageId)
    change(chatId, { turns: [...others, turn] })
  }

  const isBusyIn = (chatId: string): boolean =>
    isCardBusy(store.getState()) ||
    talkOf(chatId).turns.some(({ state }) => ['asking', 'writing', 'finding'].includes(state)) ||
    store.getState().outbox.some((one) => one.chatId === chatId && one.state === 'sending')

  /** Makes a chat known to the server. One that was deleted there goes on under another id. */
  async function make({ source }: Place, from: string): Promise<ApiFailure | null> {
    const isNew = store.getState().unmade.includes(from)
    let id = from
    let answer = await source.cy.createChat(id)
    if (!answer.ok && answer.error.code === 'not_saved') {
      id = Crypto.randomUUID()
      answer = await source.cy.createChat(id)
    }
    if (!answer.ok) return answer.error
    if (isNew || id !== from) {
      const { chat } = answer.data
      const empty: Chat = { ...chat, canSend: true, replyPending: false, messages: [] }
      client.setQueryData<Chat>(chatKey(mode, id), empty)
    } else {
      // It may have been there, with messages.
      void client.invalidateQueries({ queryKey: chatKey(mode, id) })
    }
    const { chosen, unmade } = store.getState()
    store.setState({ unmade: unmade.filter((one) => one !== from) })
    if (id !== from) {
      const { draft } = talkOf(from)
      change(from, { draft: '' })
      change(id, { draft })
      tell(
        { type: 'moved', from, to: id },
        { chosen: chosen === null || chosen === from ? id : chosen },
      )
    }
    return null
  }

  /** Sends one message of the outbox, which is on the phone by then. */
  async function deliver(place: Place, from: string, id: string, isGone: boolean): Promise<void> {
    await saving
    if (isGone || store.getState().unmade.includes(from) || loaded(from) === undefined) {
      const why = await make(place, from)
      if (why !== null) return tell({ type: 'failed', id, why })
    }
    // A load may have shown meanwhile that the server has it.
    const now = unsentOf(id)
    if (now === undefined) return
    const { chatId, text } = now
    await hear(place, chatId, { id, text }, false, (why) => {
      const isHeld = HAS_IT.includes(why.code)
      if (isHeld) take(chatId, now, 'finding')
      else tell({ type: 'failed', id, why })
      reloadIfUnsure(chatId, why)
    })
  }

  /** The server has it: it goes from the outbox to the turns in one step. */
  function take(chatId: string, { id, text }: Asked, state: Turn['state']): Turn {
    const above = askedIn(loaded(chatId)?.messages ?? [], talkOf(chatId).turns)
    const known = talkOf(chatId).turns.find(({ messageId }) => messageId === id)
    const isLoaded = loaded(chatId) !== undefined
    const turn: Turn = known ?? {
      messageId: id,
      text,
      pieces: [],
      state,
      above: isLoaded ? above : null,
    }
    const { talks } = store.getState()
    const { turns, ...talk } = talkOf(chatId)
    const others = turns.filter(({ messageId }) => messageId !== id)
    tell(
      { type: 'taken', id },
      { talks: { ...talks, [chatId]: { ...talk, turns: [...others, { ...turn, state }] } } },
    )
    return turn
  }

  /** Asks for a reply and shows it as it comes. `refuse`: no line of it ever came. */
  async function hear(
    { source, timeZone }: Place,
    chatId: string,
    asked: Asked,
    retry: boolean,
    refuse: (why: ApiFailure) => void,
  ): Promise<void> {
    let pieces: readonly Piece[] = []
    let turn: Turn | null = null
    const show = (state: Turn['state']): void => {
      turn ??= take(chatId, asked, state)
      const { why: _, isStuck: __, ...rest } = turn
      setTurn(chatId, { ...rest, pieces, state })
    }
    const request = { ...asked, ...(retry ? { retry } : {}), timeZone }
    const answer = await source.cy.sendMessage(chatId, request, (line) => {
      pieces = withLine(pieces, line)
      show('writing')
    })
    if (answer.ok && answer.data !== 'lost') {
      if (DROPPED.includes(answer.data)) pieces = []
      show(answer.data)
      reload(chatId)
    } else if (answer.ok || turn !== null) show('finding')
    else refuse(answer.error)
  }

  return {
    store,
    open: (chatId) => store.setState({ chosen: chatId }),
    startNew: () => store.setState(({ newId }) => ({ chosen: newId })),
    change,

    takeEarly(chatId) {
      const { draft } = talkOf(NO_CHAT)
      if (draft === '') return
      change(NO_CHAT, { draft: '' })
      change(chatId, { draft })
    },

    start() {
      if (kept !== null) void readKept(kept)
      return client.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return
        const chatId = String((event.query.queryKey as readonly unknown[]).at(-1))
        if (event.query.queryHash !== hashKey(chatKey(mode, chatId))) return
        heard(chatId, event.query.state.data as Chat)
      })
    },

    async knownAs(id) {
      if (kept === null) return
      await readKept(kept)
      if (account !== null && account !== id) {
        tell({ type: 'cleared', ids: store.getState().outbox.map((one) => one.id) })
      }
      account = id
      const aside = await kept.readAside(id)
      const known = store.getState().outbox
      if (aside.length > 0) add(aside)
      if (aside.length === 0 && known.length === 0) return
      saving = saving.then(() => kept.save({ account, outbox: store.getState().outbox }))
      if ((await saving) === true) await kept.forgetAside()
    },

    async send(place, chatId, text) {
      if (isBusyIn(chatId)) return
      const { newId, unmade, talks, outbox } = store.getState()
      const talk = talkOf(chatId)
      const chat = loaded(chatId)
      const isUnmade = chatId === newId || unmade.includes(chatId)
      const earlier = outbox.flatMap((one) => (one.chatId === chatId ? [one.id] : []))
      const above =
        chat === undefined && !isUnmade
          ? null
          : lastAbove([...askedIn(chat?.messages ?? [], talk.turns), ...earlier])
      const id = Crypto.randomUUID()
      // The words leave the box in the same step.
      tell(
        { type: 'typed', chatId, id, text, above },
        {
          talks: { ...talks, [chatId]: { ...talk, draft: '', isOver: false } },
          ...(chatId === newId && {
            chosen: chatId,
            newId: Crypto.randomUUID(),
            unmade: [...unmade, chatId],
          }),
        },
      )
      await deliver(place, chatId, id, false)
    },

    async retry(place, id) {
      const one = unsentOf(id)
      if (one === undefined || isBusyIn(one.chatId)) return
      tell({ type: 'retried', id })
      await deliver(place, one.chatId, id, one.why?.code === 'not_found')
    },

    remove: (id) => tell({ type: 'deleted', id }),
    unmake: (chatId) => store.setState(({ unmade }) => ({ unmade: [...unmade, chatId] })),

    async askAgain(place, chatId, asked) {
      if (isBusyIn(chatId)) return
      change(chatId, { isOver: false })
      const { why: _, ...turn } = take(chatId, asked, 'asking')
      setTurn(chatId, { ...turn, state: 'asking' })
      await hear(place, chatId, asked, true, (why) => {
        if (why.code === 'turn_in_flight') setTurn(chatId, { ...turn, state: 'finding' })
        else if (HAS_IT.includes(why.code)) {
          // It is there and gets no other answer: after the look, nothing else helps.
          setTurn(chatId, { ...turn, state: 'finding', isStuck: true })
        } else setTurn(chatId, { ...turn, state: 'left', why })
        reloadIfUnsure(chatId, why)
      })
    },

    async look(source, chatId) {
      const query = chatQuery(source, mode, chatId)
      // A load that began before the message was sent doesn't know of it.
      await client.cancelQueries({ queryKey: query.queryKey }, { silent: true })
      let chat: Chat
      try {
        chat = await client.fetchQuery({ ...query, staleTime: 0, retry: false })
      } catch (error) {
        // Otherwise another load took over from this one.
        return error instanceof LoadError ? 'failed' : 'pending'
      }
      if (chat.replyPending) return 'pending'
      const turns = talkOf(chatId).turns.map((turn): Turn =>
        turn.state === 'finding' ? { ...turn, state: 'left' } : turn,
      )
      change(chatId, { turns })
      reloadOthers()
      return 'found'
    },

    async answerCard({ source, timeZone }, chatId, { id, kind, proposal }, how) {
      if (kind === 'other' || proposal === null) return
      const held = store.getState().cards[id]
      if (held?.busy) return
      if (held !== undefined && held.outcome !== null && held.outcome !== 'failed') return
      const set = (state: Partial<CardState>): void =>
        changeCard(id, { how, busy: false, outcome: null, failure: null, ...state })

      set({ busy: true })
      const card: AnsweredCard = { id, kind, proposal }
      if (how === 'confirm') {
        const answer = await source.cy.confirmCard(chatId, card)
        set(answer.ok ? { outcome: answer.data } : { failure: answer.error })
        // Without an answer as well: it may have been done all the same.
        reload(chatId)
        return
      }
      const answer = await source.cy.declineCard(chatId, { card, timeZone })
      const code = answer.ok ? undefined : answer.error.code
      // It was confirmed before, and the answer to that was lost.
      if (code === 'already_stored') set({ outcome: 'done' })
      else if (code === 'already_answered' || (answer.ok && answer.data === 'done')) {
        set({ outcome: 'skipped' })
      } else if (!answer.ok) set({ failure: answer.error })
      else set({ failure: { kind: answer.data === 'lost' ? 'server' : CUT_SHORT } })
      reload(chatId)
    },
  }
}
