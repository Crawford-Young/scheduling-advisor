import {
  focusManager,
  onlineManager,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'

import { rowsOf, tailOf, type Row, type Tail } from '@/pure/chat-turns'
import type { ChatCard, ChatListItem } from '@/pure/chat-types'
import type { Outbox } from '@/pure/outbox'
import { createKeptOutbox } from '@/storage/kept-outbox'

import { phoneUses24h } from './clock'
import {
  createCyTalks,
  isCardBusy,
  NO_CHAT,
  NO_TALK,
  type CardState,
  type CyTalks,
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

/** A chat of which the phone has only what was not sent. */
export interface UnsentChat {
  readonly id: string
  /** Its first words, as the server would name it. */
  readonly title: string
}

export interface Cy {
  /** `gone`: the chat was deleted. What is loaded, or was sent just now, is `ready`. */
  readonly status: 'loading' | 'error' | 'gone' | 'ready'
  readonly chats: {
    /** The last used first; null when they were never loaded. */
    readonly items: readonly ChatListItem[] | null
    /** Not among `items`. The one written to last comes first. */
    readonly unsent: readonly UnsentChat[]
    /** The ids of all chats with a message that was not sent. */
    readonly withUnsent: readonly string[]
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
  /** A message is on its way or a reply is being written: nothing else can be sent. */
  readonly isAnswering: boolean
  /** A card is being answered: until then nothing can be sent. */
  readonly isCardBusy: boolean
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
  /** Sends a message that was not sent once more, as it was. */
  readonly retry: (messageId: string) => void
  /** Deletes a message that was not sent. */
  readonly remove: (messageId: string) => void
  /** Asks for the missing reply `tail` tells of. */
  readonly askAgain: () => void
  readonly lookAgain: () => void
  readonly confirm: (card: ChatCard) => void
  readonly decline: (card: ChatCard) => void
}

const staleOf = ({ isError, error }: UseQueryResult<unknown>): 'offline' | 'failed' | null =>
  isError ? reasonOf(error) : null

function statusOf(chat: UseQueryResult<unknown>, hasOwn: boolean): Cy['status'] {
  if (hasOwn || chat.data !== undefined) return 'ready'
  if (!chat.isError) return 'loading'
  return isGone(chat) ? 'gone' : 'error'
}

const isGone = ({ error }: UseQueryResult<unknown>): boolean =>
  error instanceof LoadError && error.isGone

function unsentChats(
  outbox: Outbox,
  listed: readonly ChatListItem[] | undefined,
): readonly UnsentChat[] {
  const chats = new Map<string, UnsentChat>()
  for (const { chatId: id, text: title } of outbox) {
    if (!chats.has(id) && !listed?.some((chat) => chat.id === id)) chats.set(id, { id, title })
  }
  return [...chats.values()].reverse()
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
  const { mode, source, timeZone, ready, store } = useData()
  const client = useQueryClient()
  const profile = useProfile()
  const [talks] = useState(() =>
    createCyTalks(client, mode, mode === 'live' ? createKeptOutbox(store) : null),
  )
  const held = useStore(talks.store)
  const { chosen, newId, talks: all, outbox, isRead, unmade, cards } = held
  const [refreshing, setRefreshing] = useState(false)

  const list = useQuery({ ...chatsQuery(source, mode), enabled: ready })
  // The newest chat when the list came first, or the one with a message that was not sent. What
  // becomes newer later doesn't take its place.
  const [first, setFirst] = useState<string | null>(null)
  if (first === null && isRead) {
    const start = outbox.at(-1)?.chatId ?? (list.data && (list.data[0]?.id ?? newId))
    if (start !== undefined) setFirst(start)
  }
  const chatId = chosen ?? first
  const isNew = chatId === newId || (chatId !== null && unmade.includes(chatId))
  const chat = useQuery({
    ...chatQuery(source, mode, chatId ?? ''),
    enabled: ready && chatId !== null && !isNew,
  })

  useEffect(() => talks.start(), [talks])
  const account = profile.data?.id
  useEffect(() => {
    if (account) void talks.knownAs(account)
  }, [talks, account])
  // Before it is drawn, so the words never leave the composer.
  useLayoutEffect(() => {
    if (chatId !== null) talks.takeEarly(chatId)
  }, [talks, chatId])

  const talk = all[chatId ?? NO_CHAT] ?? NO_TALK
  const messages = chat.data?.messages ?? []
  const unsent = outbox.filter((one) => one.chatId === chatId)
  const hasOwn = isNew || talk.turns.length > 0 || unsent.length > 0
  const listStatus = list.isError ? 'error' : 'loading'
  const status = chatId === null ? listStatus : statusOf(chat, hasOwn)
  const tail = tailOf(messages, talk.turns, chat.data?.replyPending ?? false)
  const isAnswering =
    unsent.some(({ state }) => state === 'sending') ||
    tail?.how === 'writing' ||
    tail?.how === 'looking'
  // A chat that isn't on the server has nothing to load: its message says what is the matter.
  const hasNoOther = unsent.length > 0 && chat.data === undefined && isGone(chat)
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
      unsent: unsentChats(outbox, list.data),
      withUnsent: [...new Set(outbox.map((one) => one.chatId))],
      stale: staleOf(list),
      loadedAtMs: list.dataUpdatedAt,
      reload: () => void list.refetch(),
    },
    chatId,
    rows: rowsOf(messages, talk.turns, unsent),
    tail,
    isOver: talk.isOver,
    canSend: chat.data?.canSend ?? true,
    draft: talk.draft,
    isAnswering,
    isCardBusy: isCardBusy(held),
    cards,
    stale: hasNoOther ? null : staleOf(chatId === null ? list : chat),
    loadedAtMs: chat.dataUpdatedAt,
    refreshing,
    use24h: profile.data?.use24h ?? phoneUses24h(),
    refresh: () => {
      setRefreshing(true)
      inChat((id) => talks.change(id, { isOver: false }))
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
        return talks.send(place, id, text)
      }),
    retry: (messageId) => void (isAnswering || talks.retry(place, messageId)),
    remove: (messageId) => {
      // With its last message goes all there was of this chat: it is an empty new one again.
      if (hasNoOther) inChat(talks.unmake)
      talks.remove(messageId)
    },
    askAgain: () =>
      inChat((id) => {
        if (tail?.again !== undefined && !isAnswering) void talks.askAgain(place, id, tail.again)
      }),
    lookAgain: () => inChat((id) => talks.change(id, { isOver: false })),
    confirm: (card) => answerCard(card, 'confirm'),
    decline: (card) => answerCard(card, 'decline'),
  }
}
