import {
  focusManager,
  onlineManager,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import * as Crypto from 'expo-crypto'
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'

import { rowsOf, tailOf, type Row, type Tail } from '@/pure/chat-turns'
import type { Chat, ChatCard, ChatListItem } from '@/pure/chat-types'
import { sendProblem, type Problem } from '@/pure/cy-text'

import { phoneUses24h } from './clock'
import {
  createCyTalks,
  isCardBusy,
  NO_CHAT,
  NO_TALK,
  type CardState,
  type CyTalks,
  type Talk,
} from './cy-talks'
import { useData } from './DataProvider'
import { chatQuery, chatsQuery, LoadError, reasonOf } from './queries'
import type { CybondSource } from './source'
import { useProfile } from './useProfile'

/** Between two looks for a reply whose connection was lost. */
const LOOK_AGAIN_MS = 4_000
/** Five minutes, which is longer than Cy writes. */
const MOST_LOOKS = 75

export type { CardState }

export interface Cy {
  /** `gone`: the chat was deleted. What is loaded, or was sent just now, is `ready`. */
  readonly status: 'loading' | 'error' | 'gone' | 'ready'
  readonly chats: {
    /** The last used first; null when they were never loaded. */
    readonly items: readonly ChatListItem[] | null
    readonly stale: 'offline' | 'failed' | null
    readonly loadedAtMs: number
    readonly reload: () => void
  }
  /** Null while nobody knows which chat is the newest. */
  readonly chatId: string | null
  readonly rows: readonly Row[]
  readonly tail: Tail | null
  /** The phone stopped looking for the reply `tail` tells of. */
  readonly isOver: boolean
  /** False when the chat goes on on the website. */
  readonly canSend: boolean
  readonly draft: string
  readonly isSending: boolean
  /** A message is on its way or a reply is being written: nothing else can be sent. */
  readonly isAnswering: boolean
  /** A card is being answered: until then nothing can be sent. */
  readonly isCardBusy: boolean
  readonly problem: Problem | null
  /** By the card's id: those that were answered since the app was opened. */
  readonly cards: Readonly<Record<string, CardState>>
  /** Why the last load of what is shown failed. */
  readonly stale: 'offline' | 'failed' | null
  readonly loadedAtMs: number
  readonly refreshing: boolean
  readonly use24h: boolean
  readonly refresh: () => void
  readonly open: (chatId: string) => void
  readonly startNew: () => void
  readonly setDraft: (draft: string) => void
  readonly send: () => void
  /** Sends the message that failed, or whose reply is missing, as it was. */
  readonly tryAgain: () => void
  readonly lookAgain: () => void
  readonly confirm: (card: ChatCard) => void
  readonly decline: (card: ChatCard) => void
}

const staleOf = ({ isError, error }: UseQueryResult<unknown>): 'offline' | 'failed' | null =>
  isError ? reasonOf(error) : null

function statusOf(
  chat: UseQueryResult<unknown>,
  { isNew, hasTurns }: { readonly isNew: boolean; readonly hasTurns: boolean },
): Cy['status'] {
  if (isNew || hasTurns || chat.data !== undefined) return 'ready'
  if (!chat.isError) return 'loading'
  return chat.error instanceof LoadError && chat.error.isGone ? 'gone' : 'error'
}

/** What went wrong with the last message. Not once other words were typed. */
function problemOf({ problem, draft }: Talk): Talk['problem'] {
  if (problem === null) return null
  return problem.attempt.retry || problem.attempt.text === draft.trim() ? problem : null
}

/** What is below the last message, unless the way of the next one is told instead. */
function shownTail(talk: Talk, chat: Chat | undefined): Tail | null {
  if (talk.sending !== null) return talk.sending.retry ? { how: 'writing' } : null
  if (problemOf(talk) !== null) return null
  return tailOf(chat?.messages ?? [], talk.turns, chat?.replyPending ?? false)
}

/** Loads the chat until the missing reply is there: only while the app is open, and not forever. */
function useLooks(
  talks: CyTalks,
  source: CybondSource,
  chatId: string | null,
  isLooking: boolean,
): void {
  const isOpen = useSyncExternalStore(
    (onChange) => focusManager.subscribe(onChange),
    () => focusManager.isFocused(),
  )

  useEffect(() => {
    if (chatId === null || !isLooking || !isOpen) return
    let looks = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let isStopped = false
    const look = async (): Promise<void> => {
      const seen = await talks.look(source, chatId)
      if (isStopped || seen === 'found') return
      looks += 1
      if (seen === 'failed' || looks === MOST_LOOKS) talks.change(chatId, { isOver: true })
      else timer = setTimeout(() => void look(), LOOK_AGAIN_MS)
    }
    void look()
    return () => {
      isStopped = true
      clearTimeout(timer)
    }
  }, [talks, source, chatId, isLooking, isOpen])

  // Back in the app, or back online, is reason enough to look once more.
  useEffect(() => {
    if (chatId === null) return
    const lookAgain = (isBack: boolean): void => {
      if (isBack) talks.change(chatId, { isOver: false })
    }
    const stops = [focusManager.subscribe(lookAgain), onlineManager.subscribe(lookAgain)]
    return () => stops.forEach((stop) => stop())
  }, [talks, chatId])
}

/** The Cy tab. It holds all of it, so nothing is left once the tab is gone. */
export function useCy(): Cy {
  const { mode, source, timeZone, ready } = useData()
  const client = useQueryClient()
  const profile = useProfile()
  const [talks] = useState(() => createCyTalks(client, mode))
  const held = useStore(talks.store)
  const { chosen, newId, talks: all, cards } = held
  const [refreshing, setRefreshing] = useState(false)

  const list = useQuery({ ...chatsQuery(source, mode), enabled: ready })
  // The newest chat when the list came first. What becomes newer later doesn't take its place.
  const [first, setFirst] = useState<string | null>(null)
  if (first === null && list.data !== undefined) setFirst(list.data[0]?.id ?? newId)
  const chatId = chosen ?? first
  const isNew = chatId === newId
  const chat = useQuery({
    ...chatQuery(source, mode, chatId ?? ''),
    enabled: ready && chatId !== null && !isNew,
  })

  useEffect(() => talks.follow(), [talks])
  // Before it is drawn, so the words never leave the composer.
  useLayoutEffect(() => {
    if (chatId !== null) talks.takeEarly(chatId)
  }, [talks, chatId])

  const talk = all[chatId ?? NO_CHAT] ?? NO_TALK
  const messages = chat.data?.messages ?? []
  const status =
    chatId === null
      ? list.isError
        ? 'error'
        : 'loading'
      : statusOf(chat, { isNew, hasTurns: talk.turns.length > 0 })
  const tail = shownTail(talk, chat.data)
  const problem = problemOf(talk)
  const isAnswering = talk.sending !== null || tail?.how === 'writing' || tail?.how === 'looking'
  useLooks(talks, source, chatId, tail?.how === 'looking' && !talk.isOver)

  /** Without a chat there is nothing to do but write. */
  const inChat = (act: (chatId: string) => unknown): void => {
    if (chatId !== null) void act(chatId)
  }
  const place = { source, timeZone }
  const answerCard = (card: ChatCard, how: CardState['how']): void =>
    inChat((id) => (isAnswering ? undefined : talks.answerCard(place, id, card, how)))

  return {
    status,
    chats: {
      items: list.data ?? null,
      stale: staleOf(list),
      loadedAtMs: list.dataUpdatedAt,
      reload: () => void list.refetch(),
    },
    chatId,
    rows: rowsOf(messages, talk.turns),
    tail,
    isOver: talk.isOver,
    canSend: chat.data?.canSend ?? true,
    draft: talk.draft,
    isSending: talk.sending !== null,
    isAnswering,
    isCardBusy: isCardBusy(held),
    problem: problem === null ? null : sendProblem(problem.failure),
    cards,
    stale: staleOf(chatId === null ? list : chat),
    loadedAtMs: chat.dataUpdatedAt,
    refreshing,
    use24h: profile.data?.use24h ?? phoneUses24h(),
    refresh: () => {
      setRefreshing(true)
      const loads = [list.refetch(), ...(chatId === null || isNew ? [] : [chat.refetch()])]
      void Promise.all(loads).finally(() => setRefreshing(false))
    },
    open: talks.open,
    startNew: talks.startNew,
    setDraft: (draft) => talks.change(chatId ?? NO_CHAT, { draft }),
    send: () =>
      inChat((id) => {
        const text = talk.draft.trim()
        if (text === '' || isAnswering || status !== 'ready') return
        const failed = problem?.attempt
        const attempt =
          failed?.retry === false ? failed : { id: Crypto.randomUUID(), text, retry: false }
        return talks.send(place, id, attempt)
      }),
    tryAgain: () =>
      inChat((id) => {
        const again = tail?.again === undefined ? undefined : { ...tail.again, retry: true }
        const attempt = problem?.attempt ?? again
        return attempt === undefined ? undefined : talks.send(place, id, attempt)
      }),
    lookAgain: () => inChat((id) => talks.change(id, { isOver: false })),
    confirm: (card) => answerCard(card, 'confirm'),
    decline: (card) => answerCard(card, 'decline'),
  }
}
