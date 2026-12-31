'use client'
import * as React from 'react'
import Link from 'next/link'
import { useChat } from '@ai-sdk/react'
import { APICallError, DefaultChatTransport, getToolName, isToolUIPart } from 'ai'
import { isProposalCard } from '@/components/chat/drawn-tool-results'
import type { UIMessage } from 'ai'
import { ChatMessagesPanel } from '@/components/chat/chat-messages-panel'
import type { AppEvent, CreatedEvent, EventProposal } from '@/components/chat/tool-result-renderer'
import type { ChatAppendMessage } from '@/components/chat/event-proposal-card'
import { MIN_TOKEN_BALANCE } from '@/components/chat/min-token-balance'
import type { ConversationMessage } from '@/server/queries/conversations'
import {
  CONVERSATION_DELETED_EVENT,
  type ConversationDeletedDetail,
} from '@/lib/chat/conversation-deleted'
import type {
  CardOutcome,
  CarriedProposal,
  PendingWalkCard,
  PendingHabit,
} from '@/lib/chat/pending-proposals'
import type { WalkOfChat } from '@/lib/chat/session-walk'
import { CardSavesContext, type TrackSave } from '@/components/chat/card-saves'
import { cardSaveState } from '@/lib/chat/card-saves-state'
import { cardSaveKey } from '@/lib/chat/pending-proposals'
import { isConfirmSignal, isHiddenSignal } from '@/lib/chat/card-signal'
import { CUT_OFF_METADATA, CUT_OFF_NOTE, CUT_OFF_ROLE, isCutOffMessage } from '@/lib/chat/cut-off'
import { withConfirmedRecords, type ConfirmedRecord } from '@/lib/chat/confirmed-record'
import { extractText } from '@/lib/chat/message-content'
import { endsUnanswered } from '@/lib/chat/request-parts'
import { conversationTitleFrom } from '@/lib/chat/conversation-title'
import {
  clearComposerDraft,
  declineReason,
  joinTexts,
  returnToDraft,
  saveComposerDraft,
  subscribeToReturnedDrafts,
  takeComposerDraft,
} from '@/lib/chat/composer-draft'
import { HTTP_FORBIDDEN, HTTP_PAYMENT_REQUIRED, isFinalError } from '@/lib/chat/final-error'
import { REFUSED_FINISH_REASON } from '@/lib/chat/finish-reason'
import {
  openSaveCount,
  openSavesSettled,
  subscribeToOpenSaves,
  trackOpenSave,
} from '@/lib/chat/open-saves'
import {
  closeCard,
  decideCard,
  keepOpenCard,
  openCards,
  settleOpenCards,
} from '@/lib/chat/open-cards'
import { REPLY_PENDING_WINDOW_MS } from '@/lib/chat/reply-pending'
import { CHAT_STREAM_ERROR_MESSAGE, isConnectionLost } from '@/lib/chat/stream-error'
import { HTTP_CONFLICT } from '@/lib/chat/turn-in-flight'
import { HTTP_UNAUTHORIZED } from '@/lib/login-callback'
import { chatTurnIdSchema, MAX_CHAT_MESSAGE_LENGTH } from '@/lib/schemas/chat'
import { reportError } from '@/lib/report-error'
import { noticeActionError } from '@/lib/action-error-notice'
import { getTokenBalanceAction } from '@/server/actions/tokens'
import { setConversationTitle } from '@/server/actions/conversations'

const CHAT_API_ROUTE = '/api/chat'
// Read out when a reply lands: only that it arrived, not the answer's words.
const REPLIED_NOTE = 'Cy replied.'
const WAITING_NOTE = 'Cy replied. Confirm or deny is waiting.'
const MIN_TITLE_MESSAGE_COUNT = 2
// A refused reply is no useChat error, so it gets one: the panel shows its
// usual "couldn't respond" row with Retry (it never shows this message text).
// It carries the text of an error the route streams, the one non-HTTP error
// the panel offers Retry for: the refused turn has ended (#48 review).
const REFUSED_REPLY_ERROR = new Error(CHAT_STREAM_ERROR_MESSAGE)
// Beside the loading dots while a reply started before a reload is still coming.
const STILL_REPLYING_NOTE = 'Cy is still replying…'
// Beside the loading dots while a Retry waits for a card's save to answer.
const SAVING_FIRST_NOTE = 'Saving what you confirmed first…'
// Above the composer when a message is held back for a card's save.
const SEND_HELD_NOTE = 'Saving what you confirmed first. Send again in a moment.'
// At the composer when the popup's lazy create fails: nothing was sent (#266).
const START_FAILED_NOTE = "Couldn't start the chat, so your message wasn't sent. Try again."
// cybond-specs#50: card lines that no send on this page could deliver.
const CARD_LINE_DROPPED_NOTE = "Cy didn't get your last card response."
// cybond-specs#50: card lines held behind a turn that did not end well. They
// live in this page's memory, so a reload (the only way past some errors) loses them.
const CARD_LINE_WAITING_NOTE = 'Your card response is waiting to send. Reloading drops it.'
const CARD_LINES_WAITING_NOTE = 'Your card responses are waiting to send. Reloading drops them.'
// cybond-specs#50: after the surface unmounts, a card line that meets the turn
// lock's 409 is sent again. The turn holding the lock is one the route runs on
// after useChat stopped reading it, or one a reload waited for; either ends
// within the reply window (its deadline plus the settle). So the waits double
// from the first up to the cap, and stop once they have covered that window:
// ten tries after the first, each a 409 that stores and charges nothing.
const CONFLICT_RETRY_FIRST_DELAY_MS = 5_000
const CONFLICT_RETRY_MAX_DELAY_MS = 40_000
const CONFLICT_RETRY_BACKOFF_FACTOR = 2
const CONFLICT_RETRY_WINDOW_MS = REPLY_PENDING_WINDOW_MS

const isConflict = (error: Error | undefined): boolean =>
  APICallError.isInstance(error) && error.statusCode === HTTP_CONFLICT

// The session had ended: the route, or the proxy before it, refused the request.
const isSignedOut = (error: Error | undefined): boolean =>
  APICallError.isInstance(error) && error.statusCode === HTTP_UNAUTHORIZED

/** Refused before anything was stored or charged. */
const storedNothing = (error: Error | undefined): boolean => isConflict(error) || isSignedOut(error)
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_UNAVAILABLE = 503
// The statuses the route answers only before it stores the user turn. A 500 is
// not one of them: it can come after.
const REFUSED_UNSTORED: readonly number[] = [
  HTTP_CONFLICT,
  HTTP_UNAUTHORIZED,
  HTTP_PAYMENT_REQUIRED,
  HTTP_FORBIDDEN,
  HTTP_TOO_MANY_REQUESTS,
  HTTP_UNAVAILABLE,
]
const isRefusedUnstored = (error: Error): boolean =>
  APICallError.isInstance(error) && REFUSED_UNSTORED.includes(error.statusCode ?? 0)

/** The person's text goes back to them: nothing stored it, or nobody can tell. */
const handsTextBack = (error: Error): boolean => isRefusedUnstored(error) || isConnectionLost(error)

/**
 * The id of the last stored message when it is a user turn and a question is
 * still unanswered: what a Retry sends again. A history that ends on a cut-off
 * marker has none, as the marker draws its own Retry.
 */
function unansweredTurnId(history: readonly ConversationMessage[]): string | null {
  const last = history.at(-1)
  return last?.role === 'user' && endsUnanswered(history) ? last.id : null
}

/** Whether the newest question on screen has no answer: the next turn answers it. */
function questionOpen(messages: readonly UIMessage[]): boolean {
  return endsUnanswered(
    messages.map((message) => ({
      role: isCutOffMessage(message) ? CUT_OFF_ROLE : message.role,
      content: message.parts,
    })),
  )
}

/** The tool calls whose cards a message holds. */
function toolCallIdsIn({ parts }: UIMessage): readonly string[] {
  return parts.flatMap((part) => ('toolCallId' in part ? [part.toolCallId] : []))
}

/** What to say of a reply that has arrived. */
function noteFor({ parts }: UIMessage): string {
  const waits = parts.some(
    (part) =>
      isToolUIPart(part) &&
      part.state === 'output-available' &&
      isProposalCard(getToolName(part), part.output),
  )
  return waits ? WAITING_NOTE : REPLIED_NOTE
}

// A fixed locale, as the composer's own counter uses.
const COUNT_FORMAT = new Intl.NumberFormat('en-US')

/** At the composer when Send is pressed on a text `over` characters past the limit. */
function tooLongNote(over: number): string {
  const count = `${COUNT_FORMAT.format(over)} ${over === 1 ? 'character' : 'characters'}`
  return `This message is ${count} too long to send. Shorten it and try again.`
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface ChatSurfaceProps {
  readonly conversation: { readonly id: string; readonly title: string | null } | null
  readonly initialMessages: readonly ConversationMessage[]
  readonly initialTokenBalance: number
  readonly prefill?: string
  readonly onScheduleUpdate?: (weekStart: string, events: readonly AppEvent[]) => void
  readonly onItemConfirmed?: (
    action: string,
    entityType: 'habit' | 'goal' | 'event',
    date?: string,
    time?: string,
  ) => void
  /**
   * A turn whose line has Cy make a change (an older card's confirm) has ended.
   * `onItemConfirmed` fires as that line goes out, before the change is made.
   */
  readonly onConfirmTurnEnd?: () => void
  /** A habit card opened; `onEventResolved` tells when it is decided or dropped. */
  readonly onHabitProposed?: (habit: PendingHabit) => void
  readonly onEventProposed?: (proposal: EventProposal) => void
  readonly onEventResolved?: (
    toolCallId: string,
    outcome: 'confirmed' | 'denied',
    created?: CreatedEvent,
  ) => void
  readonly onEnsureConversation?: () => Promise<{ id: string }>
  // Proposals carried across the popup → /chat expand handoff, rendered as
  // actionable cards below the (text-only) message history.
  readonly carriedProposals?: readonly CarriedProposal[]
  // Fired as a message goes out: the prefill was used, and must not come back.
  readonly onPrefillSent?: () => void
  readonly inlineDayPreview?: boolean
  /** Offers starter prompts in an empty chat opened without a prefill (the popup). */
  readonly showStarters?: boolean
  // Fired with the auto-generated title so the host header can show it at once
  // instead of "Untitled" (the title otherwise only arrives on the next load).
  readonly onTitleGenerated?: (title: string) => void
  // The page loaded while the server was still generating the reply to the
  // newest user turn (cybond-specs#48). The host re-reads the page until the
  // reply lands, then drops this; the stored history replaces the messages.
  readonly awaitingReply?: boolean
  /** The session a walk-through is for, and whether it is checked in (cybond-specs#5). */
  readonly walk?: WalkOfChat
}

export function ChatSurface({
  conversation,
  initialMessages,
  initialTokenBalance,
  prefill,
  onScheduleUpdate,
  onItemConfirmed,
  onConfirmTurnEnd,
  onHabitProposed,
  onEventProposed,
  onEventResolved,
  onEnsureConversation,
  carriedProposals,
  onPrefillSent,
  inlineDayPreview,
  showStarters = false,
  onTitleGenerated,
  awaitingReply = false,
  walk,
}: ChatSurfaceProps): React.JSX.Element {
  // As it was when the chat opened: a check-in saved here is its card's to say.
  const [walkAtOpen] = React.useState(walk)
  const [tokenBalance, setTokenBalance] = React.useState(initialTokenBalance)
  const [conversationId, setConversationId] = React.useState<string | null>(
    conversation?.id ?? null,
  )
  // ai@7's useChat no longer owns the input — controlled input is the caller's.
  const [input, setInputState] = React.useState('')
  // What the composer holds, ahead of the next render, for the draft kept on unmount.
  const inputRef = React.useRef('')
  const setInput = React.useCallback((text: string): void => {
    inputRef.current = text
    setInputState(text)
  }, [])
  // Set once the surface is gone, its composer with it.
  const leftRef = React.useRef(false)
  const deletedRef = React.useRef(false)
  // The typed text of the newest request that sent a new user turn: the
  // composer's, or the reason on a declined card (empty for any other card
  // line). Null for a Retry, whose user turn is stored already.
  const unsentRef = React.useRef<string | null>(null)
  // Texts the route refused whose turns stay on screen, by turn id: a Retry
  // sends one again, and leaving the chat keeps the rest as its draft.
  const refusedRef = React.useRef<ReadonlyMap<string, string>>(new Map())
  // The id of the user turn in the newest request, which can fail before it renders.
  const postedIdRef = React.useRef('')
  /** `text` goes out: from here on its own send tells whether it comes back. */
  const holdUnsent = React.useCallback((text: string): void => {
    unsentRef.current = text
    refusedRef.current = new Map(
      [...refusedRef.current].filter(([, refused]) => refused.trim() !== text.trim()),
    )
  }, [])
  // For what goes on after unmount, whose callbacks must not change with it.
  const conversationIdRef = React.useRef(conversationId)
  React.useLayoutEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])
  /** A text that was not sent, before anything newer: in the composer, or once that is gone, the draft. */
  const handBack = React.useCallback(
    (text: string | null): void => {
      const id = conversationIdRef.current
      if (!leftRef.current) setInput(joinTexts([text, inputRef.current]))
      else if (text?.trim() && id !== null && !deletedRef.current) returnToDraft(id, text)
    },
    [setInput],
  )
  // A send in flight, from the submit until useChat is done with it.
  const sendingRef = React.useRef(false)
  const [isSending, setIsSending] = React.useState(false)
  // The popup's lazy create failed, so the newest submit sent nothing (#266).
  const [startFailed, setStartFailed] = React.useState(false)
  // The text Send refused as too long; editing it takes the message away.
  const [tooLong, setTooLong] = React.useState({ text: '', presses: 0 })

  // DefaultChatTransport sends UIMessage-shaped messages (with `parts`) by
  // default, but the /api/chat route validates a `{ role, content }[]` body.
  // prepareSendMessagesRequest flattens each message's text parts back to a
  // string so the wire format matches the server zod schema; `conversationId`
  // rides through the transport body (per-send override handles lazy create).
  // Unmounting aborts the request in useChat, which then reports nothing of it.
  // So the signal is not passed on: how the send ended is still read here, and a
  // text that was not stored is handed back. useChat cancels an open stream itself.
  const post = React.useCallback<typeof fetch>(
    async (url, init) => {
      const text = unsentRef.current
      try {
        const response = await fetch(url, { ...init, signal: null })
        if (init?.signal?.aborted && REFUSED_UNSTORED.includes(response.status)) handBack(text)
        return response
      } catch (error) {
        if (init?.signal?.aborted) handBack(text)
        throw error
      }
    },
    [handBack],
  )
  const transport = React.useMemo(
    () =>
      new DefaultChatTransport<UIMessage>({
        api: CHAT_API_ROUTE,
        fetch: post,
        body: { conversationId },
        // Only the newest turn (the user's) goes on the wire: the route keeps the
        // history itself and refuses any role but user (#332, #274). The
        // trigger tells a Retry, whose resent turn is stored once (#334, #353).
        // The turn's own uuid goes too: the route stores it under that id, so
        // a Retry of an identical question that was never stored is answered
        // (#885). An id that is no uuid is left off, never sent to be refused.
        prepareSendMessagesRequest: ({ messages: outgoing, body, trigger }) => {
          postedIdRef.current = outgoing.at(-1)!.id
          return {
            body: {
              ...body,
              messages: outgoing.slice(-1).map((m) => ({
                role: m.role,
                content: extractText(m.parts),
                ...(chatTurnIdSchema.safeParse(m.id).success && { id: m.id }),
              })),
              trigger,
            },
          }
        },
      }),
    [conversationId, post],
  )

  // Replayed history is text-only (proposeEvent tool blocks are never
  // persisted), mapped into the ai@7 UIMessage shape ({ parts: [text] }). A
  // cut-off marker (#894) becomes an assistant message with no parts, which the
  // panel shows as "Cy was cut off": Retry's regenerate drops it as the
  // trailing assistant message and resends the question.
  const replayedMessages = React.useMemo<UIMessage[]>(
    () =>
      initialMessages.map((m) =>
        m.role === CUT_OFF_ROLE
          ? { id: m.id, role: 'assistant', parts: [], metadata: CUT_OFF_METADATA }
          : { id: m.id, role: m.role, parts: [{ type: 'text' as const, text: m.content }] },
      ),
    [initialMessages],
  )

  // A send of ours that has not settled. useChat settles it only after its
  // status, its error and onFinish's refusal are set; the ref closes the gap
  // before the next render.
  const turnRef = React.useRef(false)
  const [turnOpen, setTurnOpen] = React.useState(false)
  const [lineDropped, setLineDropped] = React.useState(false)
  // A line that answers with nothing running lets the queue past a failed,
  // refused or cut-off turn, as a typed message would; the oldest still goes
  // first. The next send of ours ends that: if it fails, only a press goes past it.
  const [pressedPast, setPressedPast] = React.useState(false)
  // The newest send of ours is a Retry: its question is stored, so a refusal
  // hands nothing back to the composer (#898).
  const [isRetry, setIsRetry] = React.useState(false)
  // The id of the marker left by a turn cut while this page sent or awaited it,
  // so it is announced (#897). The next send clears it: one that is refused
  // leaves the marker last again, and it would be read out twice.
  const [liveCutId, setLiveCutId] = React.useState<string | null>(null)
  // Set only as a reply lands here, never from the history a chat opens with.
  const [replyNote, setReplyNote] = React.useState('')
  // The newest send of ours, settled or not: a card line sent after the surface
  // unmounts goes once it has settled.
  const lastSendRef = React.useRef<Promise<void>>(Promise.resolve())
  // The error the newest send ended with, if any: what a card line answering
  // after unmount reads in place of the error row.
  const lastErrorRef = React.useRef<Error | undefined>(undefined)
  const runTurn = React.useCallback(
    (turn: () => Promise<void>, retrying = false): Promise<void> => {
      turnRef.current = true
      lastErrorRef.current = undefined
      setTurnOpen(true)
      setIsRetry(retrying)
      setLiveCutId(null)
      setReplyNote('')
      setLineDropped(false)
      setPressedPast(false)
      const run = (async (): Promise<void> => {
        try {
          await turn()
        } finally {
          turnRef.current = false
          setTurnOpen(false)
        }
      })()
      lastSendRef.current = run
      return run
    },
    [],
  )

  // This conversation's card saves that have not answered (`open-saves.ts`), and
  // whether a Retry waits for them.
  const savingCount = React.useSyncExternalStore(
    subscribeToOpenSaves,
    () => openSaveCount(conversationId),
    () => 0,
  )
  const [retryHeld, setRetryHeld] = React.useState(false)
  // Send was pressed while a save was open; said until the saves have answered.
  const [sendHeld, setSendHeld] = React.useState(false)
  if (sendHeld && savingCount === 0) setSendHeld(false)
  const trackSave = React.useCallback<TrackSave>(
    (save) => trackOpenSave(conversationId, save),
    [conversationId],
  )

  // What the person confirmed in a reply that then failed: its cards go with
  // it, the changes are made. The lines each reply's cards sent are kept by its
  // id, so a card that is still on screen gets no second row.
  const confirmedRef = React.useRef(new Map<string, readonly string[]>())
  const [droppedReplies, setDroppedReplies] = React.useState<readonly ConfirmedRecord[]>([])

  // The id of the last message when a reply was refused. A refusal ends the
  // stream normally (no useChat error) and its reply is often empty, so the
  // panel would otherwise show nothing at all. Keyed to the last message, so a
  // newer message (a send, or a retry's reply) clears it.
  const [refusedAfterId, setRefusedAfterId] = React.useState<string | null>(null)
  // A stored history that already ends unanswered (a failed turn, then a reload)
  // gets the same row. Set after mount: an alert that is in the page's html from
  // the start is not read out. A turn still running is settled by the wait below.
  const [unansweredAtMount] = React.useState(() =>
    awaitingReply ? null : unansweredTurnId(initialMessages),
  )
  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRefusedAfterId(unansweredAtMount)
  }, [unansweredAtMount])

  // The proposed events and habits nobody confirmed or declined yet, by tool call. A reply
  // that fails takes its own with it: they are declined for the host, whose
  // schedule takes the proposed times off.
  const openEventsRef = React.useRef(new Set<string>())
  // Every card this surface drew, decided ones too: none is drawn a second time.
  const drawnRef = React.useRef(new Set<string>())
  const declineOpenEvents = React.useCallback(
    (toolCallIds: readonly string[]): void => {
      toolCallIds
        .filter((id) => openEventsRef.current.delete(id))
        .forEach((id) => {
          closeCard(conversationIdRef.current!, id)
          onEventResolved?.(id, 'denied')
        })
    },
    [onEventResolved],
  )

  const { messages, sendMessage, regenerate, setMessages, status, error, clearError } =
    useChat<UIMessage>({
      transport,
      messages: replayedMessages,
      // A uuid per message, so a sent turn's id is one the route can store (#885).
      generateId: () => crypto.randomUUID(),
      // #48 review: a 409 or a 401 stored nothing, so the send's user turn
      // leaves the screen and its text goes back in the composer, before
      // anything newer typed there, to send again once the turn in flight ends,
      // or once the person has signed in again. A connection
      // lost before any reply streamed may or may not have stored it: the turn
      // stays and the error row offers a reload, but the text comes back too.
      onError: (err) => {
        lastErrorRef.current = err
        const sent = unsentRef.current
        unsentRef.current = null
        if (sent === null) return
        if (!handsTextBack(err)) return
        // Its turn stays, with the error row's Retry or link: not in the composer
        // too. A chat closed while it was being created has neither row nor turn.
        if (isRefusedUnstored(err) && !storedNothing(err) && !leftRef.current) {
          if (sent !== '') {
            refusedRef.current = new Map([...refusedRef.current, [postedIdRef.current, sent]])
          }
          return
        }
        if (storedNothing(err)) {
          setMessages((current) =>
            current.at(-1)?.role === 'user' ? current.slice(0, -1) : current,
          )
        }
        handBack(sent)
      },
      onFinish: async ({ messages: finished, finishReason, isError }) => {
        const refusedNow = !isError && finishReason === REFUSED_FINISH_REASON
        // A 409 or a 401 stored and charged nothing: no reply of its own to drop
        // (onError has taken its turn off, so the last reply is an earlier one)
        // and no new balance to read.
        const unstored = isError && storedNothing(lastErrorRef.current)
        let kept = finished
        if ((isError && !unstored) || refusedNow) {
          // The server stores neither a failed turn (#335) nor a refused one, so
          // drop any partial text that streamed before it; Retry then resends the
          // same user turn. A failure shows useChat's own error row.
          const last = finished.at(-1)
          if (last?.role === 'assistant') {
            kept = finished.slice(0, -1)
            declineOpenEvents(toolCallIdsIn(last))
            const afterId = kept.at(-1)?.id
            const lines = confirmedRef.current.get(last.id) ?? []
            setDroppedReplies((current) => [...current, { id: last.id, afterId, lines }])
            // #897: a turn its deadline cut shows the row a reload would show,
            // in place of the error row.
            const cut = isError && isCutOffMessage(last)
            if (cut) {
              kept = [
                ...kept,
                { id: last.id, role: 'assistant', parts: [], metadata: CUT_OFF_METADATA },
              ]
              setLiveCutId(last.id)
            }
            setMessages(kept)
            if (cut) clearError()
          }
        }
        setRefusedAfterId(refusedNow ? (kept.at(-1)?.id ?? null) : null)
        const reply = finished.at(-1)
        if (!isError && !refusedNow && reply?.role === 'assistant') setReplyNote(noteFor(reply))
        if (unstored) return
        const asked = finished.findLast((m) => m.role === 'user')
        if (asked && isConfirmSignal(extractText(asked.parts))) onConfirmTurnEnd?.()
        try {
          const balance = await getTokenBalanceAction()
          setTokenBalance(balance)
          window.dispatchEvent(new CustomEvent('token-balance-changed'))
        } catch (error) {
          // Non-fatal, a stale balance is fine; an ended session is said once.
          noticeActionError(error)
        }
      },
    })

  // Once the reply streams, the route has the user turn: a later error hands
  // nothing back to the composer.
  React.useEffect(() => {
    if (status === 'streaming') unsentRef.current = null
  }, [status])

  // A reply still being generated after a reload counts as loading: no send
  // starts a second paid turn over it (#48).
  const isLoading = status === 'submitted' || status === 'streaming' || awaitingReply

  // #48: the reply the page waited for has landed in the stored history. useChat
  // reads its messages once, so they are replaced here. The server charged it,
  // and the same page re-read brought the new balance: the composer takes it,
  // and the token chip is told to re-read its own. A turn that ended refused or
  // failed stored no reply, so the history still ends on the user's question:
  // it gets the error row with Retry, as on the page that sent it (#883). So
  // does one that ends on the cut-off marker it began with: the turn awaited was
  // a Retry that stored nothing (#898). A wait only ever begins at mount.
  const [firstAwaitedId] = React.useState(replayedMessages.at(-1)?.id)
  const wasAwaitingRef = React.useRef(awaitingReply)
  // Still true in the render where the wait ends, until the outcome below is in.
  const [awaitUnsettled, setAwaitUnsettled] = React.useState(awaitingReply)
  React.useEffect(() => {
    const wasAwaiting = wasAwaitingRef.current
    wasAwaitingRef.current = awaitingReply
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAwaitUnsettled(awaitingReply)
    if (!wasAwaiting || awaitingReply) return
    setMessages(replayedMessages)
    const last = replayedMessages.at(-1)
    const cut = last !== undefined && isCutOffMessage(last)
    const retryFailed = cut && last.id === firstAwaitedId
    if (cut && !retryFailed) setLiveCutId(last.id)
    // The history is text only: what waits is what this tab kept of the cards.
    if (!cut && last?.role === 'assistant') {
      const waits = openCards(conversationId).some((card) => card.outcome === undefined)
      setReplyNote(waits ? WAITING_NOTE : REPLIED_NOTE)
    }
    setRefusedAfterId(retryFailed ? last.id : unansweredTurnId(initialMessages))
    setTokenBalance(initialTokenBalance)
    window.dispatchEvent(new CustomEvent('token-balance-changed'))
  }, [
    awaitingReply,
    initialMessages,
    replayedMessages,
    firstAwaitedId,
    setMessages,
    initialTokenBalance,
    conversationId,
  ])
  const refused = !isLoading && refusedAfterId !== null && messages.at(-1)?.id === refusedAfterId

  // cybond-specs#50: card-driven transcript lines ([CONFIRMED]/[DENY]/[CONFIRM])
  // are user turns, and a second POST during a turn meets the turn lock (409) and
  // is lost. So every line is queued, and the effect below sends one at a time. A
  // card calls `append` when its server action answers, with the `append` of the
  // render it was pressed in, which can be after the surface has unmounted (the
  // popup closed, New chat, Expand). So the queue and what is running are refs;
  // `heldCount` mirrors the queue's length for rendering.
  const heldRef = React.useRef<ChatAppendMessage[]>([])
  const [heldCount, setHeldCount] = React.useState(0)
  const inFlightRef = React.useRef(false)
  const mountedRef = React.useRef(false)

  // Once unmounted nothing shows an error row, so no line waits behind a turn
  // that did not end well: each goes once the send before it has settled, and
  // every open save has answered, as it may answer the question again. Behind
  // an error no send gets past it is dropped, as on the mounted surface. useChat
  // stops reading a reply on unmount, but the route runs that turn on with the
  // lock held, so a 409 is sent again (see CONFLICT_RETRY_*); after the window
  // the line is dropped unsaid, as nothing is left on screen to say it.
  const deliverAfterUnmount = React.useCallback(
    async (line: ChatAppendMessage): Promise<void> => {
      const reason = declineReason(line)
      let waited = 0
      let wait = CONFLICT_RETRY_FIRST_DELAY_MS
      await openSavesSettled(conversationIdRef.current)
      const held = lastErrorRef.current
      if (held !== undefined && isFinalError(held)) return handBack(reason)
      for (;;) {
        lastErrorRef.current = undefined
        // Handed back below, not by each 409.
        unsentRef.current = null
        await sendMessage({ text: line.content })
        const failed = lastErrorRef.current as Error | undefined
        if (failed === undefined) return
        if (!isConflict(failed) || waited >= CONFLICT_RETRY_WINDOW_MS) {
          if (handsTextBack(failed)) handBack(reason)
          return
        }
        await delay(wait)
        waited += wait
        wait = Math.min(wait * CONFLICT_RETRY_BACKOFF_FACTOR, CONFLICT_RETRY_MAX_DELAY_MS)
      }
    },
    [sendMessage, handBack],
  )
  const sendAfterUnmount = React.useCallback((): void => {
    for (const line of heldRef.current.splice(0)) {
      const deliver = (): Promise<void> => deliverAfterUnmount(line)
      lastSendRef.current = lastSendRef.current.then(deliver, deliver).catch(reportError)
    }
  }, [deliverAfterUnmount])
  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sendAfterUnmount()
    }
  }, [sendAfterUnmount])

  const append = React.useCallback(
    (message: ChatAppendMessage, replyId?: string): void => {
      if (replyId !== undefined && isHiddenSignal(message.content)) {
        const lines = [...(confirmedRef.current.get(replyId) ?? []), message.content]
        confirmedRef.current.set(replyId, lines)
        setDroppedReplies((current) =>
          current.map((reply) => (reply.id === replyId ? { ...reply, lines } : reply)),
        )
      }
      heldRef.current.push(message)
      if (!mountedRef.current) return sendAfterUnmount()
      // sendingRef: a submit (its lazy create) that has not rendered yet.
      if (!turnRef.current && !inFlightRef.current && !sendingRef.current) setPressedPast(true)
      setHeldCount(heldRef.current.length)
    },
    [sendAfterUnmount],
  )

  const lastMessage = messages.at(-1)
  const cutOff = lastMessage !== undefined && isCutOffMessage(lastMessage)
  const finalError = error !== undefined && isFinalError(error)
  const inFlight = isLoading || isSending || turnOpen || awaitUnsettled
  const stopped = error !== undefined || refused || cutOff
  const unanswered = !inFlight && questionOpen(messages)
  React.useLayoutEffect(() => {
    inFlightRef.current = inFlight
  }, [inFlight])

  // A card belongs to the reply that drew it. A carried one marked `unfinished`
  // is of the reply that was coming when the popup expanded: while that question
  // stays unanswered, the turn that answers it may draw the card again, so the
  // open one goes, or two could make the same event. One already confirmed or
  // declined stays, with its outcome, and so does every card of an answered reply.
  const marksStandRef = React.useRef(true)
  React.useEffect(() => {
    if (!inFlight && !unanswered) marksStandRef.current = false
  }, [inFlight, unanswered])
  // Cards handed over to a /chat that loaded as a new page are kept for the next
  // visit: a decided one reports nothing as it is drawn. A layout effect, so it
  // runs before the open cards report themselves and their order stays.
  React.useLayoutEffect(() => {
    if (conversationId === null) return
    carriedProposals?.forEach((card) => {
      drawnRef.current.add(card.toolCallId)
      keepOpenCard(conversationId, card)
    })
  }, [conversationId, carriedProposals])
  // The conversation's cards that no message here holds (`open-cards.ts`):
  // drawn before the chat was last left. The one being saved is read at once; the
  // others once its saves have answered. Each is shown once its reply is known to
  // have answered.
  const [reopened, setReopened] = React.useState<readonly CarriedProposal[]>([])
  React.useEffect(() => {
    if (conversationId === null) return
    if (!inFlight) {
      settleOpenCards(
        conversationId,
        messages.map((m) => ({ id: m.id, role: isCutOffMessage(m) ? CUT_OFF_ROLE : m.role })),
      )
    }
    // While a save is out only the card being saved is shown, as saving.
    const more = openCards(conversationId).filter(
      (card) =>
        !card.unfinished &&
        !drawnRef.current.has(card.toolCallId) &&
        (savingCount === 0 || cardSaveState(cardSaveKey(card)).saving),
    )
    more.forEach(({ toolCallId }) => drawnRef.current.add(toolCallId))
    if (more.length > 0) setReopened((current) => [...current, ...more])
  }, [conversationId, inFlight, savingCount, messages])
  const [droppedCarried, setDroppedCarried] = React.useState<readonly string[]>([])
  const shownCarried = React.useMemo(() => {
    if (reopened.length + droppedCarried.length === 0) return carriedProposals ?? []
    const byId = new Map([...(carriedProposals ?? []), ...reopened].map((p) => [p.toolCallId, p]))
    return [...byId.values()].filter((p) => !droppedCarried.includes(p.toolCallId))
  }, [carriedProposals, reopened, droppedCarried])
  const questionId = messages.findLast((m) => m.role === 'user')?.id
  const questionIdRef = React.useRef(questionId)
  React.useLayoutEffect(() => {
    questionIdRef.current = questionId
  }, [questionId])
  const openCard = React.useCallback(
    (card: EventProposal | PendingHabit | PendingWalkCard): void => {
      openEventsRef.current.add(card.toolCallId)
      drawnRef.current.add(card.toolCallId)
      // A card drawn again keeps its own mark and question.
      const known = shownCarried.find((p) => p.toolCallId === card.toolCallId)
      const unfinished = inFlightRef.current
      const drawn = { ...card, questionId: questionIdRef.current, unfinished }
      keepOpenCard(conversationIdRef.current!, known ?? drawn)
    },
    [shownCarried],
  )
  const proposeEvent = React.useCallback(
    (proposal: EventProposal): void => {
      openCard(proposal)
      onEventProposed?.(proposal)
    },
    [onEventProposed, openCard],
  )
  const proposeHabit = React.useCallback(
    (habit: PendingHabit): void => {
      openCard(habit)
      onHabitProposed?.(habit)
    },
    [onHabitProposed, openCard],
  )
  // A decided card stays with the chat, as Saved, Added or Declined.
  const keepDecision = React.useCallback((toolCallId: string, outcome: CardOutcome): void => {
    openEventsRef.current.delete(toolCallId)
    decideCard(conversationIdRef.current!, toolCallId, outcome)
  }, [])
  const resolveEvent = React.useCallback<NonNullable<ChatSurfaceProps['onEventResolved']>>(
    (toolCallId, outcome, created) => {
      keepDecision(toolCallId, outcome)
      onEventResolved?.(toolCallId, outcome, created)
    },
    [keepDecision, onEventResolved],
  )
  const dropUnfinishedCards = React.useCallback((): void => {
    if (!marksStandRef.current) return
    const open = shownCarried
      .filter((p) => p.unfinished && openEventsRef.current.has(p.toolCallId))
      .map((p) => p.toolCallId)
    if (open.length === 0) return
    declineOpenEvents(open)
    setDroppedCarried((current) => [...current, ...open])
  }, [shownCarried, declineOpenEvents])

  // Held lines wait behind a turn that did not end well, so its Retry stays
  // offered. Behind an error no send gets past they are dropped, and it is said.
  // ai@7 has no `append`, so `sendMessage` carries the line; the conversation
  // exists by the time a card resolves, so the transport body has its id.
  React.useEffect(() => {
    const next = heldRef.current[0]
    if (next === undefined || inFlight || turnRef.current) return
    if (finalError) {
      const reasons = heldRef.current.map(declineReason)
      heldRef.current = []
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHeldCount(0)
      handBack(joinTexts(reasons))
      setPressedPast(false)
      setLineDropped(true)
      return
    }
    if (stopped && (!pressedPast || savingCount > 0)) return
    if (unanswered) dropUnfinishedCards()
    heldRef.current.shift()
    setHeldCount(heldRef.current.length)
    holdUnsent(declineReason(next) ?? '')
    void runTurn(() => sendMessage({ text: next.content })).catch(reportError)
  }, [
    heldCount,
    inFlight,
    finalError,
    stopped,
    unanswered,
    pressedPast,
    savingCount,
    dropUnfinishedCards,
    handBack,
    holdUnsent,
    runTurn,
    sendMessage,
  ])
  const lineWaiting = heldCount > 0 && stopped && !inFlight && !finalError
  const waitingNote = heldCount === 1 ? CARD_LINE_WAITING_NOTE : CARD_LINES_WAITING_NOTE

  // Called bare, so the click event never reaches regenerate (#486).
  const retry = React.useCallback((): void => {
    unsentRef.current = null
    // A question the route refused is not stored: this is its first send again.
    const refusedText = refusedRef.current.get(questionIdRef.current!)
    const answerAgain = async (): Promise<void> => {
      if (openSaveCount(conversationId) > 0) {
        setRetryHeld(true)
        await openSavesSettled(conversationId)
        setRetryHeld(false)
        // Closed meanwhile: nobody would see the reply. The held lines still go.
        if (!mountedRef.current) return
      }
      dropUnfinishedCards()
      if (refusedText !== undefined) holdUnsent(refusedText)
      await regenerate()
    }
    void runTurn(answerAgain, refusedText === undefined).catch(reportError)
  }, [conversationId, dropUnfinishedCards, holdUnsent, regenerate, runTurn])

  const activeConversationId = conversation?.id ?? null
  const activeConversationTitle = conversation?.title ?? null

  // The title waits until the reply is done (#48): setConversationTitle
  // revalidates, and a revalidating action answered by a newer deployment makes
  // Next reload the page, which cut the reply off mid-stream.
  React.useEffect(() => {
    if (isLoading) return
    if (activeConversationId === null) return
    if (activeConversationTitle !== null) return
    if (messages.length < MIN_TITLE_MESSAGE_COUNT) return
    const firstUser = messages.find((m) => m.role === 'user')
    if (!firstUser) return
    const title = conversationTitleFrom(extractText(firstUser.parts))
    void setConversationTitle(activeConversationId, title)
    onTitleGenerated?.(title)
  }, [isLoading, messages, activeConversationId, activeConversationTitle, onTitleGenerated])

  // A composer nobody has typed in since its prefill: its whole text, and the
  // part of it that was the person's own draft.
  const untouchedRef = React.useRef<{ readonly text: string; readonly own: string } | null>(null)
  // Strict mode runs effects twice; the second seed would replace a kept draft.
  const seenPrefillRef = React.useRef<string | undefined>(undefined)
  React.useEffect(() => {
    const seen = seenPrefillRef.current
    seenPrefillRef.current = prefill
    if (prefill === undefined || prefill === seen || inputRef.current !== '') return
    // An external prop (a quick-action deep link) seeds the composer once per change.
    untouchedRef.current = { text: prefill, own: '' }
    setInput(prefill)
  }, [prefill, setInput])

  // #883: the text kept for this conversation when it was last left comes back
  // to the composer, before a prefill, and so does one handed back while the chat
  // is open. Read after mount, as storage is client-only.
  React.useEffect(() => {
    if (conversationId === null) return
    const take = (): void => {
      const draft = takeComposerDraft(conversationId)
      if (draft === null) return
      const seeded = inputRef.current
      const untouched = seeded !== '' && seeded === untouchedRef.current?.text
      // Strict mode's second run finds the draft its first one took and kept again.
      if (draft === seeded || (untouched && untouchedRef.current?.own === draft)) return
      // The prompt can be in the draft already: edited, or its send was refused.
      const text = untouched && draft.includes(seeded) ? draft : joinTexts([draft, seeded])
      if (untouched) untouchedRef.current = { text, own: draft }
      setInput(text)
    }
    take()
    return subscribeToReturnedDrafts(take)
  }, [conversationId, setInput])

  // The popup closing, New chat or another page unmounts the surface: its text is
  // kept for the way back. An empty composer (its text was sent) drops an older
  // draft. A prefill nobody touched is not kept, or it would come back in place
  // of the next one; nor is the text of a deleted conversation.
  React.useEffect(() => {
    function handleDeleted(event: Event): void {
      const { conversationId: id } = (event as CustomEvent<ConversationDeletedDetail>).detail
      if (id === conversationIdRef.current) deletedRef.current = true
    }
    window.addEventListener(CONVERSATION_DELETED_EVENT, handleDeleted)
    return () => window.removeEventListener(CONVERSATION_DELETED_EVENT, handleDeleted)
  }, [])
  React.useLayoutEffect(() => {
    leftRef.current = false
    return () => {
      leftRef.current = true
      const id = conversationIdRef.current
      const text = inputRef.current
      const untouched = untouchedRef.current
      if (id === null || deletedRef.current) return
      if (text !== untouched?.text) saveComposerDraft(id, text)
      else if (untouched.own !== '') saveComposerDraft(id, untouched.own)
      if (refusedRef.current.size === 0) return
      saveComposerDraft(id, joinTexts([...refusedRef.current.values(), takeComposerDraft(id)]))
    }
  }, [])

  // The error row's reload keeps the composer's text for after it (#883), and
  // the reasons typed on declined cards whose lines it drops.
  const reloadKeepingDraft = React.useCallback((): void => {
    const reasons = heldRef.current.map(declineReason)
    const text = joinTexts([...refusedRef.current.values(), ...reasons, input])
    if (conversationId !== null) saveComposerDraft(conversationId, text)
    window.location.reload()
  }, [conversationId, input])

  // "Sign in again" leaves the page, so the composer's text is kept for the way
  // back. Back can also show this same page again, its composer as it was: the
  // kept copy goes then, or it would come back later, after it was sent.
  const signedOut = isSignedOut(error)
  React.useEffect(() => {
    if (!signedOut || conversationId === null) return
    const keep = (): void =>
      saveComposerDraft(conversationId, joinTexts([...refusedRef.current.values(), input]))
    const drop = (event: PageTransitionEvent): void => {
      if (event.persisted) clearComposerDraft(conversationId)
    }
    window.addEventListener('pagehide', keep)
    window.addEventListener('pageshow', drop)
    return () => {
      window.removeEventListener('pagehide', keep)
      window.removeEventListener('pageshow', drop)
    }
  }, [signedOut, conversationId, input])

  async function submit(e?: React.FormEvent): Promise<void> {
    e?.preventDefault()
    const text = input.trim()
    // turnRef: a held card line can have just gone out, before useChat says so.
    if (text === '' || sendingRef.current || turnRef.current || isLoading) return
    // A text handed back can make the composer longer than the route takes: it is
    // said by how much, and the person cuts it.
    if (text.length > MAX_CHAT_MESSAGE_LENGTH) {
      return setTooLong(({ presses }) => ({ text: input, presses: presses + 1 }))
    }
    // A message past an unanswered question has Cy answer it, as a Retry does, and
    // draw a card again whose save has not landed. It waits for another press.
    if (unanswered && openSaveCount(conversationId) > 0) return setSendHeld(true)
    // One send at a time. The ref closes the gap before the next render (two
    // presses in one frame); the cleared composer and `isSending` cover the
    // lazy create's round trip, during which useChat is still 'ready'. A second
    // submit there would create a second conversation and a second paid run.
    sendingRef.current = true
    setIsSending(true)
    setStartFailed(false)
    setInput('')
    untouchedRef.current = null
    try {
      let id = conversationId
      if (id === null) {
        try {
          id = (await onEnsureConversation!()).id
        } catch (error) {
          // Nothing was sent: hand the text back, before anything newer typed,
          // and say so. Handled here, as the panel drops this promise.
          // A session that has ended is the signed-out notice, not a fault.
          handBack(input)
          if (noticeActionError(error)) return
          reportError(error)
          setStartFailed(true)
          return
        }
        conversationIdRef.current = id
        setConversationId(id)
      }
      onPrefillSent?.()
      if (unanswered) dropUnfinishedCards()
      holdUnsent(input)
      await runTurn(() => sendMessage({ text }, { body: { conversationId: id } }))
    } catch (error) {
      // The panel drops this promise too. The ensure call above handles its
      // own failure; this keeps any action error on the shared notice.
      if (noticeActionError(error)) return
      reportError(error)
    } finally {
      sendingRef.current = false
      setIsSending(false)
    }
  }

  const composerError =
    tooLong.presses > 0 && tooLong.text === input
      ? tooLongNote(input.trim().length - MAX_CHAT_MESSAGE_LENGTH)
      : startFailed
        ? START_FAILED_NOTE
        : undefined
  const cardLineNote = lineDropped ? CARD_LINE_DROPPED_NOTE : lineWaiting ? waitingNote : undefined
  const shownMessages = React.useMemo(
    () => withConfirmedRecords(messages, droppedReplies),
    [messages, droppedReplies],
  )

  const zeroBalanceCta = (
    <div className="border-border flex flex-col items-center gap-3 border-t p-6 text-center">
      <h2 className="text-foreground text-sm font-semibold">You&apos;re out of tokens</h2>
      <p className="text-muted-foreground max-w-sm text-sm">
        Cy plans your schedule, reschedules what slipped, and reflects on your day with you. Top up
        to keep going.
      </p>
      <Link
        href="/tokens"
        className="bg-primary text-primary-foreground inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-all hover:opacity-90 active:scale-[0.98]"
      >
        Get tokens
      </Link>
    </div>
  )

  return (
    <CardSavesContext.Provider value={trackSave}>
      {/* Mounted empty so its text is read out: a reply's arrival, or the cut-off
        row that replaces an error alert. */}
      <span role="status" className="sr-only">
        {cutOff && lastMessage.id === liveCutId ? CUT_OFF_NOTE : replyNote}
      </span>
      <ChatMessagesPanel
        messages={shownMessages}
        input={input}
        setInput={setInput}
        handleSubmit={submit}
        isLoading={isLoading || isSending || retryHeld}
        loadingNote={
          awaitingReply ? STILL_REPLYING_NOTE : retryHeld ? SAVING_FIRST_NOTE : undefined
        }
        composerError={composerError}
        composerErrorKey={tooLong.presses}
        notice={sendHeld ? SEND_HELD_NOTE : cardLineNote}
        append={append}
        onScheduleUpdate={onScheduleUpdate}
        onItemConfirmed={onItemConfirmed}
        onHabitProposed={proposeHabit}
        onWalkCardProposed={openCard}
        onWalkCardDecided={keepDecision}
        onEventProposed={proposeEvent}
        onEventResolved={resolveEvent}
        carriedProposals={shownCarried.length > 0 ? shownCarried : undefined}
        inlineDayPreview={inlineDayPreview}
        walk={walkAtOpen}
        showStarters={showStarters && prefill === undefined}
        inputReplacement={tokenBalance < MIN_TOKEN_BALANCE ? zeroBalanceCta : undefined}
        error={retryHeld ? undefined : (error ?? (refused ? REFUSED_REPLY_ERROR : undefined))}
        onRetry={retry}
        retryRefused={isRetry}
        onReload={reloadKeepingDraft}
      />
    </CardSavesContext.Provider>
  )
}
