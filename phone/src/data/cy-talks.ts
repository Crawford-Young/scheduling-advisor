/**
 * What was said to Cy since the app was opened, by chat, and what came of it. In memory only: it
 * goes with the sign-in. What the server holds is in the queries.
 */
import { hashKey, onlineManager, type QueryClient } from '@tanstack/react-query'
import * as Crypto from 'expo-crypto'
import { createStore, type StoreApi } from 'zustand/vanilla'

import type { ErrorCode } from '@/api/contract'
import { isAnswered, placed, withLine, type Piece, type Turn } from '@/pure/chat-turns'
import type { CardOutcome, Chat, ChatCard } from '@/pure/chat-types'
import type { CacheMode } from '@/storage/week-cache'

import { showAnswered } from './check-in-changes'
import type { AnsweredCard } from './cy-source'
import { chatKey, chatQuery, chatsKey, LoadError } from './queries'
import type { ApiFailure, ApiResult, CybondSource } from './source'

/** The message is with the server already, so its reply is there or on its way. */
const HELD: readonly (ErrorCode | undefined)[] = [
  'turn_in_flight',
  'already_answered',
  'already_stored',
]
/** Nobody knows whether the message arrived. */
const UNSURE: readonly ApiFailure['kind'][] = ['offline', 'server', 'unreadable']
/** The skipped card is recorded already. */
const SKIPPED: readonly (ErrorCode | undefined)[] = ['already_answered', 'already_stored']
/** Replies of which nothing is kept. */
const DROPPED: readonly Turn['state'][] = ['refused', 'cut_off', 'failed']

/** One message to send. Its id stays the same however often it is sent. */
export interface Attempt {
  readonly id: string
  readonly text: string
  /** The chat shows it already, and only its reply is missing. */
  readonly retry: boolean
}

export interface Talk {
  /** Typed and not sent. */
  readonly draft: string
  /** On its way: nothing came back yet. */
  readonly sending: Attempt | null
  readonly problem: { readonly failure: ApiFailure; readonly attempt: Attempt } | null
  readonly turns: readonly Turn[]
  /** The phone stopped looking for a reply that is still missing. */
  readonly isOver: boolean
}

/** Holds what is typed while nobody knows which chat is the newest. */
export const NO_CHAT = ''
export const NO_TALK: Talk = { draft: '', sending: null, problem: null, turns: [], isOver: false }

/** What the last tap on a card came to. */
export interface CardState {
  readonly how: 'confirm' | 'decline'
  readonly busy: boolean
  readonly outcome: CardOutcome | 'skipped' | null
  /** No answer: the same tap again is safe. */
  readonly failure: ApiFailure | null
}

export interface Talks {
  /** Null until a person chose a chat. */
  readonly chosen: string | null
  /** The next new chat. The server doesn't know it before the first message. */
  readonly newId: string
  readonly talks: Readonly<Record<string, Talk>>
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

export interface CyTalks {
  readonly store: StoreApi<Talks>
  readonly open: (chatId: string) => void
  readonly startNew: () => void
  readonly change: (chatId: string, part: Partial<Talk>) => void
  /** Moves what was typed before any chat was there into this one. */
  readonly takeEarly: (chatId: string) => void
  /** Hears of every load of a chat. Answers how to stop. */
  readonly follow: () => () => void
  readonly send: (place: Place, chatId: string, attempt: Attempt) => Promise<void>
  /** Loads the chat once, to see whether the missing reply is there. */
  readonly look: (source: CybondSource, chatId: string) => Promise<'found' | 'pending' | 'failed'>
  readonly answerCard: (
    place: Place,
    chatId: string,
    card: ChatCard,
    how: CardState['how'],
  ) => Promise<void>
}

export function createCyTalks(client: QueryClient, mode: CacheMode): CyTalks {
  const store = createStore<Talks>(() => ({
    chosen: null,
    newId: Crypto.randomUUID(),
    talks: {},
    cards: {},
  }))
  const talkOf = (chatId: string): Talk => store.getState().talks[chatId] ?? NO_TALK

  function change(chatId: string, part: Partial<Talk>): void {
    const talk = { ...talkOf(chatId), ...part }
    store.setState(({ talks }) => ({ talks: { ...talks, [chatId]: talk } }))
  }

  function changeCard(cardId: string, state: CardState): void {
    store.setState(({ cards }) => ({ cards: { ...cards, [cardId]: state } }))
  }

  /** The server is the truth: whatever Cy may have changed is loaded again. */
  function reload(chatId: string): void {
    void client.invalidateQueries({ queryKey: chatsKey(mode) })
    void client.invalidateQueries({ queryKey: chatKey(mode, chatId) })
    void showAnswered(client, mode, [])
  }

  /** A message without an answer may be in the chat all the same: then it needs no second send. */
  function heard(chatId: string, { messages, replyPending }: Chat): void {
    const { draft, problem, turns } = talkOf(chatId)
    if (turns.length > 0) change(chatId, { turns: placed(turns, messages) })
    if (problem === null) return
    const { id, text, retry } = problem.attempt
    if (messages.every((message) => message.id !== id)) return
    // One that was asked for again was there before; only a reply tells that this arrived.
    if (retry && !replyPending && !isAnswered(messages, id)) return
    const isUnchanged = !retry && draft.trim() === text
    change(chatId, { problem: null, ...(isUnchanged && { draft: '' }) })
    void client.invalidateQueries({ queryKey: chatsKey(mode) })
    void showAnswered(client, mode, [])
  }

  /** Makes a new chat known to the server, under another id when its own can't be used. */
  async function made({ source }: Place, chatId: string): Promise<ApiResult<string>> {
    if (chatId !== store.getState().newId) return { ok: true, data: chatId }
    let id = chatId
    let answer = await source.cy.createChat(id)
    if (!answer.ok && answer.error.code === 'not_saved') {
      id = Crypto.randomUUID()
      answer = await source.cy.createChat(id)
    }
    if (!answer.ok) return answer
    client.setQueryData<Chat>(chatKey(mode, id), {
      ...answer.data.chat,
      canSend: true,
      replyPending: false,
      messages: [],
    })
    store.setState(({ chosen, talks: { [chatId]: talk = NO_TALK, ...others } }) => ({
      chosen: chosen === null || chosen === chatId ? id : chosen,
      newId: Crypto.randomUUID(),
      talks: { ...others, [id]: talk },
    }))
    return { ok: true, data: id }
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

    follow: () =>
      client.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return
        const chatId = String((event.query.queryKey as readonly unknown[]).at(-1))
        if (event.query.queryHash !== hashKey(chatKey(mode, chatId))) return
        heard(chatId, event.query.state.data as Chat)
      }),

    async send(place, asked, attempt) {
      if (talkOf(asked).sending !== null || isCardBusy(store.getState())) return
      change(asked, { sending: attempt, problem: null, isOver: false })
      const chat = await made(place, asked)
      if (!chat.ok) {
        change(asked, { sending: null, problem: { failure: chat.error, attempt } })
        return
      }
      const chatId = chat.data
      const { id, text, retry } = attempt
      let pieces: readonly Piece[] = []
      let isTaken = false

      const show = (state: Turn['state'], isStuck = false): void => {
        // The server has the message, so the text can go. After a retry it is another one's.
        if (!isTaken) change(chatId, { sending: null, ...(retry ? {} : { draft: '' }) })
        isTaken = true
        const others = talkOf(chatId).turns.filter(({ messageId }) => messageId !== id)
        const turn: Turn = { chatId, messageId: id, text, pieces, state, isStuck }
        change(chatId, { turns: [...others, turn] })
      }

      const request = { id, text, ...(retry ? { retry } : {}), timeZone: place.timeZone }
      const answer = await place.source.cy.sendMessage(chatId, request, (line) => {
        pieces = withLine(pieces, line)
        show('writing')
      })
      if (answer.ok && answer.data !== 'lost') {
        if (DROPPED.includes(answer.data)) pieces = []
        show(answer.data)
        reload(chatId)
      } else if (answer.ok || isTaken || HELD.includes(answer.error.code)) {
        // The server has it and refused to answer it: after the look, nothing else helps.
        show('finding', retry && !answer.ok && answer.error.code !== 'turn_in_flight')
      } else {
        change(chatId, { sending: null, problem: { failure: answer.error, attempt } })
        if (!UNSURE.includes(answer.error.kind)) return
        // Without a network it loads as soon as there is one.
        const refetchType = onlineManager.isOnline() ? 'active' : 'none'
        void client.invalidateQueries({ queryKey: chatKey(mode, chatId), refetchType })
      }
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
        turn.state === 'finding' ? { ...turn, state: 'lost' } : turn,
      )
      change(chatId, { turns: placed(turns, chat.messages) })
      void client.invalidateQueries({ queryKey: chatsKey(mode) })
      void showAnswered(client, mode, [])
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
      const isSkipped = answer.ok ? answer.data === 'done' : SKIPPED.includes(answer.error.code)
      if (isSkipped) set({ outcome: 'skipped' })
      else set({ failure: answer.ok ? { kind: 'server' } : answer.error })
      reload(chatId)
    },
  }
}
