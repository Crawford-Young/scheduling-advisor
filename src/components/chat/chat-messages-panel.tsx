'use client'
import * as React from 'react'
import { cardSaveState, subscribeToCardSaveStates } from '@/lib/chat/card-saves-state'
import { COMPOSER_LABEL } from '@/components/chat/composer-label'
import Link from 'next/link'
import { APICallError, getToolName, isToolUIPart, type UIMessage } from 'ai'
import { Textarea, Button } from '@/lib/ui'
import { ArrowDown, Send } from 'lucide-react'
import { ActionCardBatch } from '@/components/chat/action-card-batch'
import { SeriesCardBatch } from '@/components/chat/series-change-card'
import {
  ProposeCheckInResult,
  ProposeEventResult,
  ProposeHabitResult,
  ProposePlanChangeResult,
  ToolResultRenderer,
} from '@/components/chat/tool-result-renderer'
import {
  isCheckInCard,
  isHabitCard,
  isPlanChangeCard,
  type CarriedProposal,
  type PendingHabit,
  type PendingWalkCard,
} from '@/lib/chat/pending-proposals'
import type { WalkOfChat } from '@/lib/chat/session-walk'
import type {
  AppEvent,
  CreatedEvent,
  EventProposal,
  ToolResultPart,
} from '@/components/chat/tool-result-renderer'
import type { ChatAppendMessage } from '@/components/chat/event-proposal-card'
import { CyAvatar } from '@/components/chat/cy-avatar'
import { isStarterDraft, StarterPrompts } from '@/components/chat/starter-prompts'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { rendersToolResult } from '@/components/chat/drawn-tool-results'
import { isHiddenSignal, userBubbleText } from '@/lib/chat/card-signal'
import { CUT_OFF_NOTE, isCutOffMessage } from '@/lib/chat/cut-off'
import { isStoppedEarlyMessage, STOPPED_EARLY_NOTE } from '@/lib/chat/turn-ending'
import { extractText } from '@/lib/chat/message-content'
import { savedCardLines } from '@/lib/chat/saved-card-lines'
import { CHAT_TOO_LARGE_MESSAGE, isConnectionLost } from '@/lib/chat/stream-error'
import { HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_PAYMENT_REQUIRED } from '@/lib/chat/final-error'
import { confirmedRows } from '@/lib/chat/confirmed-record'
import { SIGN_IN_AGAIN_LABEL, SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import { HTTP_CONFLICT, turnInFlightPlace } from '@/lib/chat/turn-in-flight'
import { HTTP_UNAUTHORIZED, redirectToLogin } from '@/lib/login-callback'
import { MAX_CHAT_MESSAGE_LENGTH } from '@/lib/schemas/chat'
import { cn } from '@/lib/utils'

/**
 * Normalize a single ai@7 UIMessage part into the renderer's `ToolResultPart`,
 * or `null` when the part is not a tool call that has produced output yet
 * (text/reasoning parts, or tool calls still streaming their input). The old
 * `toolInvocations` array + `state === 'result'` filter is replaced by walking
 * `message.parts` and gating on `state === 'output-available'`.
 */
const TOOL_OUTPUT_AVAILABLE = 'output-available'
function toToolResultPart(part: UIMessage['parts'][number]): ToolResultPart | null {
  if (!isToolUIPart(part)) return null
  if (part.state !== TOOL_OUTPUT_AVAILABLE) return null
  return { toolCallId: part.toolCallId, toolName: getToolName(part), result: part.output }
}

/** A finished tool part the renderer draws: one that earns an assistant row its Cy. */
function drawsSomething(part: UIMessage['parts'][number]): boolean {
  const toolResult = toToolResultPart(part)
  return toolResult !== null && rendersToolResult(toolResult.toolName, toolResult.result)
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

// Read in the effect only (never during render), so SSR and hydration agree.
function scrollBehavior(): ScrollBehavior {
  return window.matchMedia(REDUCED_MOTION_QUERY).matches ? 'auto' : 'smooth'
}

// cybond-specs#50: new content is followed only from this close to the end.
const FOLLOW_THRESHOLD_PX = 80
// A zoomed screen reports fractions of a pixel short of the end at the end.
const END_SLACK_PX = 1
const JUMP_TO_LATEST_LABEL = 'Jump to latest message'
const SEND_LABEL = 'Send'
// The log takes focus after a jump, so it is a named region.
const LOG_LABEL = 'Chat messages'

function distanceToEnd({ scrollTop, scrollHeight, clientHeight }: HTMLElement): number {
  return scrollHeight - scrollTop - clientHeight
}

function isNearEnd(log: HTMLElement): boolean {
  return distanceToEnd(log) <= FOLLOW_THRESHOLD_PX
}

/** A user turn the person sees as their own send. */
function isOwnLine(message: UIMessage): boolean {
  return message.role === 'user' && !isHiddenSignal(extractText(message.parts))
}

const RETRY_LABEL = 'Retry'

/**
 * The one way on an error row offers in place of Retry: a click handler, a
 * reload of the page (the surface's own when it gives one, #883) or a link.
 */
interface RecoveryAction {
  readonly label: string
  readonly run?: () => void
  readonly reload?: true
  readonly href?: string
}

/**
 * What the error row says and the one way on it offers: no `action` means
 * Retry, and a null one offers nothing (the unsent text waits in the composer),
 * or Retry when the refused request was one (`retryRefused`).
 */
interface ErrorRecovery {
  readonly message: string
  readonly action?: RecoveryAction | null
  /** No Retry, whichever request was refused. */
  readonly noRetry?: true
}

function reloadPage(): void {
  window.location.reload()
}

// The session ended (HTTP_UNAUTHORIZED, #422): a Retry is refused again, so the
// row sends the person to /login, carrying this page back as callbackUrl (#461).
// Called bare, so the click event is never passed in as the location.
function signInAgain(): void {
  redirectToLogin()
}

const RETRY_RECOVERY: ErrorRecovery = { message: "Cy couldn't respond. Try again." }
/** The output cap cut the reply: the same request would be cut again. */
const TOO_LARGE_RECOVERY: ErrorRecovery = {
  message: CHAT_TOO_LARGE_MESSAGE,
  action: null,
  noRetry: true,
}
/** A refused request: only a reload (fresh history and conversation) can move on. */
const REFUSED_RECOVERY: ErrorRecovery = {
  message: "Cy can't continue this chat.",
  action: { label: 'Reload to continue', reload: true },
}
const SIGNED_OUT_RECOVERY: ErrorRecovery = {
  message: SIGNED_OUT_NOTICE,
  action: { label: SIGN_IN_AGAIN_LABEL, run: signInAgain },
}

/** A reload shows the reply still in flight, or the one that landed. */
const RELOAD_TO_SEE_REPLY: RecoveryAction = { label: 'Reload to see the reply', reload: true }
const STILL_ANSWERING_RECOVERY: ErrorRecovery = {
  message: 'Cy is still answering.',
  action: RELOAD_TO_SEE_REPLY,
}
// A Retry whose reply already landed (#48 review): it is stored, not running.
const ALREADY_ANSWERED_RECOVERY: ErrorRecovery = {
  message: 'Cy already answered.',
  action: RELOAD_TO_SEE_REPLY,
}
// A message already stored (#878), answered or not: nothing here claims a reply.
const ALREADY_SENT_RECOVERY: ErrorRecovery = {
  message: 'This message was already sent.',
  action: { label: 'Reload to see where it stands', reload: true },
}
// The lock is per user (#48 review): a turn in another chat brings no reply to
// this page, so nothing here promises one. Sending again works once it ends.
const ANSWERING_ELSEWHERE_RECOVERY: ErrorRecovery = {
  message: 'Cy is still answering in another chat. Try again in a moment.',
  action: null,
}
const ANSWERING_SOMEWHERE_RECOVERY: ErrorRecovery = {
  message: 'Cy is still answering. Try again in a moment.',
  action: null,
}
/**
 * The connection failed after the POST went out (#48 review). The turn may
 * still be running on the server, and a Retry (regenerate) after it lands
 * would store the question again and charge again; a reload shows the truth.
 */
const CONNECTION_LOST_RECOVERY: ErrorRecovery = {
  message: 'The connection to Cy dropped.',
  action: RELOAD_TO_SEE_REPLY,
}

/** Same wording and destination as the zero-balance composer in `ChatSurface`. */
const OUT_OF_TOKENS_RECOVERY: ErrorRecovery = {
  message: "You're out of tokens.",
  action: { label: 'Get tokens', href: '/tokens' },
}

const IN_FLIGHT_RECOVERY = {
  answered: ALREADY_ANSWERED_RECOVERY,
  stored: ALREADY_SENT_RECOVERY,
  here: STILL_ANSWERING_RECOVERY,
  elsewhere: ANSWERING_ELSEWHERE_RECOVERY,
  unknown: ANSWERING_SOMEWHERE_RECOVERY,
} as const

function recoveryFor(error: Error): ErrorRecovery {
  // Every error the route streams reaches useChat as a fixed text (#335):
  // that turn has ended, so a Retry starts the only one. Any other error that
  // is no HTTP answer is the connection failing on the way.
  if (error.message === CHAT_TOO_LARGE_MESSAGE) return TOO_LARGE_RECOVERY
  if (isConnectionLost(error)) return CONNECTION_LOST_RECOVERY
  if (!APICallError.isInstance(error)) return RETRY_RECOVERY
  switch (error.statusCode) {
    case HTTP_UNAUTHORIZED:
      return SIGNED_OUT_RECOVERY
    case HTTP_PAYMENT_REQUIRED:
      return OUT_OF_TOKENS_RECOVERY
    // Another turn is still in flight (cybond-specs#48), or a Retry's reply
    // already landed: the body says whether in this chat.
    case HTTP_CONFLICT:
      return IN_FLIGHT_RECOVERY[turnInFlightPlace(error.responseBody)]
    case HTTP_BAD_REQUEST:
    case HTTP_FORBIDDEN:
      return REFUSED_RECOVERY
    default:
      return RETRY_RECOVERY
  }
}

// The composer stops at the length /api/chat accepts (#422), and shows how
// much room is left once the text is within the last tenth of it.
const COUNTER_FROM_RATIO = 0.9
const COUNTER_FROM_LENGTH = MAX_CHAT_MESSAGE_LENGTH * COUNTER_FROM_RATIO
// A fixed locale, so the server and the browser render the same digits.
const COUNT_FORMAT = new Intl.NumberFormat('en-US')
const LIMIT_TEXT = COUNT_FORMAT.format(MAX_CHAT_MESSAGE_LENGTH)
const NEAR_LIMIT_ANNOUNCEMENT = `Approaching the ${LIMIT_TEXT} character limit.`
const AT_LIMIT_ANNOUNCEMENT = 'Character limit reached.'

/** Changes only when a threshold is crossed, so typing is not read out per keystroke. */
function limitAnnouncement(length: number): string {
  if (length >= MAX_CHAT_MESSAGE_LENGTH) return AT_LIMIT_ANNOUNCEMENT
  return length >= COUNTER_FROM_LENGTH ? NEAR_LIMIT_ANNOUNCEMENT : ''
}
// Beside an assistant row: a step up from the header's size-6, top-aligned
// with the first line of the bubble.
const ROW_AVATAR_CLASS = 'size-7 mt-0.5'

// A live region announces a change to its text, and a region that mounts
// with its text already in it is not reliably announced. So the note's
// region mounts empty and its text goes in a frame later (#48 review).
interface LiveNoteProps {
  readonly text: string
}

function LiveNote({ text }: LiveNoteProps): React.JSX.Element {
  const [shown, setShown] = React.useState('')
  React.useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(text))
    return () => cancelAnimationFrame(frame)
  }, [text])
  return (
    <span role="status" className="text-muted-foreground text-sm">
      {shown}
    </span>
  )
}

/** For a walk-through opened on a session that has its check-in (cybond-specs#5). */
const CHECKED_IN_NOTE = 'This session is checked in.'

export interface ChatMessagesPanelProps {
  readonly messages: readonly UIMessage[]
  readonly input: string
  readonly setInput: (value: string) => void
  readonly handleSubmit: (e?: React.FormEvent) => void
  readonly isLoading: boolean
  // Said beside the loading dots, e.g. a reply still coming after a reload (#48).
  readonly loadingNote?: string
  // Said at the composer when a send never left, e.g. a failed lazy create (#266).
  readonly composerError?: string
  /** Changes with each press that ends in the same error, so it is read out again. */
  readonly composerErrorKey?: number
  // Said above the composer, or above what replaces it (cybond-specs#50).
  readonly notice?: string
  /** `replyId` is the reply whose card sent the line; a carried card has none. */
  readonly append: (message: ChatAppendMessage, replyId?: string) => void
  readonly onScheduleUpdate?: (weekStart: string, events: readonly AppEvent[]) => void
  readonly onItemConfirmed?: (
    action: string,
    entityType: 'habit' | 'goal' | 'event',
    date?: string,
    time?: string,
  ) => void
  readonly onHabitProposed?: (habit: PendingHabit) => void
  readonly onWalkCardProposed?: (card: PendingWalkCard) => void
  readonly onWalkCardDecided?: (toolCallId: string, outcome: 'confirmed' | 'denied') => void
  readonly onEventProposed?: (proposal: EventProposal) => void
  readonly onEventResolved?: (
    toolCallId: string,
    outcome: 'confirmed' | 'denied',
    created?: CreatedEvent,
  ) => void
  // Proposals carried across the popup → /chat expand handoff. Re-rendered here as
  // fully-actionable ✓/✗ cards outside the message loop (history is text-only).
  readonly carriedProposals?: readonly CarriedProposal[]
  readonly inlineDayPreview?: boolean
  /** The session a walk-through is for, as it was when the chat opened (cybond-specs#5). */
  readonly walk?: WalkOfChat
  /** Offers prompts to start from in an empty chat (the popup; /chat has none). */
  readonly showStarters?: boolean
  readonly inputReplacement?: React.ReactNode
  readonly error?: Error
  readonly onRetry?: () => void
  /**
   * The request that failed was a Retry, so no text waits in the composer: a
   * row that would offer nothing offers Retry again (#898).
   */
  readonly retryRefused?: boolean
  /**
   * The error row's reload: ChatSurface's keeps the composer's text across it
   * (#883). Without one, the page simply reloads.
   */
  readonly onReload?: () => void
}

export function ChatMessagesPanel({
  messages,
  input,
  setInput,
  handleSubmit,
  isLoading,
  loadingNote,
  composerError,
  composerErrorKey,
  notice,
  append,
  onScheduleUpdate,
  onItemConfirmed,
  onHabitProposed,
  onWalkCardProposed,
  onWalkCardDecided,
  onEventProposed,
  onEventResolved,
  carriedProposals,
  inlineDayPreview,
  walk,
  showStarters = false,
  inputReplacement,
  error,
  onRetry,
  retryRefused = false,
  onReload = reloadPage,
}: ChatMessagesPanelProps): React.JSX.Element {
  const bottomRef = React.useRef<HTMLDivElement>(null)
  const composerRef = React.useRef<HTMLTextAreaElement>(null)
  const counterId = React.useId()
  const composerErrorId = React.useId()
  const recovery = error === undefined ? undefined : recoveryFor(error)
  // Only the text of a card is stored, so after a reload "Proposed:" would read as
  // not saved. A Saved card on screen says it already.
  // Its own save can reach the database before it answers the page.
  const ownSave = React.useSyncExternalStore(
    subscribeToCardSaveStates,
    () =>
      carriedProposals?.some((p) => {
        if (!isCheckInCard(p)) return false
        const { saving, saved } = cardSaveState(p.toolCallId)
        return saving === true || saved === true
      }) === true,
    () => false,
  )
  const saysCheckedIn =
    !ownSave &&
    walk?.checkedIn === true &&
    messages.length > 0 &&
    !carriedProposals?.some((p) => isCheckInCard(p) && p.outcome === 'confirmed')
  const showCounter = input.length >= COUNTER_FROM_LENGTH
  const atLimit = input.length >= MAX_CHAT_MESSAGE_LENGTH
  const tooLong = composerError !== undefined && input.trim().length > MAX_CHAT_MESSAGE_LENGTH
  const composerNoteIds = [
    composerError !== undefined && composerErrorId,
    showCounter && counterId,
  ].filter(Boolean)

  // The composer grows with its text (max-h-32 then caps it and it scrolls),
  // and shrinks back to the 44px CSS floor when a send clears it. Measured before paint, so a new
  // line never shows clipped for a frame.
  React.useLayoutEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = input ? 'auto' : ''
    if (!input) return
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`
  }, [input])

  const logRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const followingRef = React.useRef(true)
  const lastScrollTopRef = React.useRef(0)
  const seenOwnLinesRef = React.useRef(new Set<string>())
  const [scrolledUp, setScrolledUp] = React.useState(false)

  const scrollToLatest = React.useCallback((): void => {
    followingRef.current = true
    setScrolledUp(false)
    bottomRef.current?.scrollIntoView({ behavior: scrollBehavior() })
  }, [])

  // A new send of the person's own always scrolls down; anything else only
  // while they are at the end. Ids are remembered, so a refused send being
  // taken back is not read as a new one.
  React.useEffect(() => {
    const seen = seenOwnLinesRef.current
    const sent = messages.filter((m) => isOwnLine(m) && !seen.has(m.id))
    sent.forEach((m) => seen.add(m.id))
    if (sent.length > 0 || followingRef.current) scrollToLatest()
  }, [messages, scrollToLatest])

  // Content that shrinks, or a log that grows (a taller window, the popup
  // expanding), can bring the end into view with no scroll event, so the button
  // is checked again when the log's content or size changes. The other way
  // round, a card can grow after the scroll (its day preview loads), so a
  // resize of the log or its content keeps the end in view while following.
  React.useEffect(() => {
    const log = logRef.current!
    const recheck = (): void => {
      if (followingRef.current || !isNearEnd(log)) return
      followingRef.current = true
      setScrolledUp(false)
    }
    const mutations = new MutationObserver(recheck)
    mutations.observe(log, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    })
    const onResize = (): void => {
      if (!followingRef.current) {
        recheck()
        return
      }
      // Moved up, with the scroll event that says so still to come.
      if (log.scrollTop < lastScrollTopRef.current) return
      if (distanceToEnd(log) > END_SLACK_PX) scrollToLatest()
    }
    const resizes = new ResizeObserver(onResize)
    resizes.observe(log)
    resizes.observe(contentRef.current!)
    return () => {
      mutations.disconnect()
      resizes.disconnect()
    }
  }, [scrollToLatest])

  // Only an upward move stops following: a smooth scroll of our own reports
  // positions short of the end on its way down.
  function onScroll(e: React.UIEvent<HTMLDivElement>): void {
    const { scrollTop } = e.currentTarget
    const movedUp = scrollTop < lastScrollTopRef.current
    lastScrollTopRef.current = scrollTop
    const atEnd = isNearEnd(e.currentTarget)
    if (!atEnd && !movedUp) return
    followingRef.current = atEnd
    setScrolledUp(!atEnd)
  }

  // The button unmounts on press, so the log takes its focus (not the composer,
  // which would open a phone's keyboard).
  function jumpToLatest(): void {
    logRef.current?.focus({ preventScroll: true })
    scrollToLatest()
  }

  // Retry's button unmounts on press too. Called bare, so the click event never
  // reaches regenerate (#486).
  function retryFromRow(): void {
    logRef.current?.focus({ preventScroll: true })
    onRetry?.()
  }

  // Only fills the composer: a message costs the person tokens, so they send it.
  function pickStarter(prompt: string): void {
    setInput(prompt)
    composerRef.current?.focus()
  }

  const startersShown =
    showStarters && !isLoading && inputReplacement === undefined && isStarterDraft(input)

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      // Like the disabled Send: no second send while one is on its way.
      if (isLoading) return
      handleSubmit()
    }
  }

  // A card restored as decided sits after the messages that were here with it,
  // so what is sent later comes below it. Held by their ids: older rows can come
  // in, and rows can go. One still open stays at the end, where it is answered.
  const [restoredIds] = React.useState(() => new Set(messages.map((m) => m.id)))
  const restoredAt = messages.findLastIndex((m) => restoredIds.has(m.id)) + 1
  const carried = carriedProposals ?? []

  const savedCards = React.useMemo(() => savedCardLines(messages), [messages])
  const rows = messages.map((message, index) => {
    if (isCutOffMessage(message)) {
      // #894: a turn its deadline cut short, live or after a reload. Only
      // the newest one, with nothing running and no error row, offers Retry.
      const retryable = index === messages.length - 1 && !isLoading && !recovery
      return (
        <div key={message.id} className="flex justify-start gap-2">
          <CyAvatar size="sm" className={ROW_AVATAR_CLASS} />
          <div className="bg-surface-raised flex items-center gap-2 rounded-lg px-3 py-2">
            <p className="text-muted-foreground text-sm">{CUT_OFF_NOTE}</p>
            {retryable && (
              <Button type="button" variant="ghost" size="sm" onClick={retryFromRow}>
                {RETRY_LABEL}
              </Button>
            )}
          </div>
        </div>
      )
    }
    const confirmed = confirmedRows(message)
    if (confirmed !== undefined) {
      return (
        <div key={message.id} className="flex justify-start gap-2">
          <CyAvatar size="sm" className={ROW_AVATAR_CLASS} />
          <div className="bg-surface-raised flex min-w-0 flex-col gap-1 rounded-lg px-3 py-2 break-words">
            {confirmed.map((row, i) => (
              <LiveNote key={i} text={row} />
            ))}
          </div>
        </div>
      )
    }
    const text = savedCards.get(message.id) ?? extractText(message.parts)
    const appendFromReply = (line: ChatAppendMessage): void => append(line, message.id)
    if (message.role === 'user' && isHiddenSignal(text)) return null
    // cybond-specs#60: a turn that wrote to the calendar, then stopped short.
    const stoppedEarly = message.role !== 'user' && isStoppedEarlyMessage(message)
    if (message.role !== 'user' && !text && !stoppedEarly && !message.parts.some(drawsSomething))
      return null
    return message.role === 'user' ? (
      <div key={message.id} className="flex justify-end">
        <div className="bg-accent max-w-[85%] rounded-2xl rounded-br-md px-3 py-2">
          <p className="text-accent-foreground text-sm whitespace-pre-wrap">
            {userBubbleText(text)}
          </p>
        </div>
      </div>
    ) : (
      <div key={message.id} className="flex justify-start gap-2 max-[20rem]:flex-col">
        <CyAvatar size="sm" className={ROW_AVATAR_CLASS} />
        <div className="max-w-[85%] min-w-0 space-y-2 max-[20rem]:w-full max-[20rem]:max-w-full">
          {text && (
            <div className="bg-surface-raised rounded-2xl rounded-bl-md px-3 py-2">
              <p className="text-foreground text-sm whitespace-pre-wrap">{text}</p>
            </div>
          )}
          {stoppedEarly && (
            <p className="text-muted-foreground px-3 text-sm">{STOPPED_EARLY_NOTE}</p>
          )}
          {/* cybond-specs#50: the message's open action cards share one "Confirm all",
              and its series cards another. */}
          <ActionCardBatch append={appendFromReply} onItemConfirmed={onItemConfirmed}>
            <SeriesCardBatch append={appendFromReply} onItemConfirmed={onItemConfirmed}>
              {message.parts.map((part) => {
                const toolResult = toToolResultPart(part)
                if (!toolResult) return null
                return (
                  <ToolResultRenderer
                    key={toolResult.toolCallId}
                    toolInvocation={toolResult}
                    append={appendFromReply}
                    onScheduleUpdate={onScheduleUpdate}
                    onItemConfirmed={onItemConfirmed}
                    onHabitProposed={onHabitProposed}
                    onWalkCardProposed={onWalkCardProposed}
                    onWalkCardDecided={onWalkCardDecided}
                    onEventProposed={onEventProposed}
                    onEventResolved={onEventResolved}
                    inlineDayPreview={inlineDayPreview}
                  />
                )
              })}
            </SeriesCardBatch>
          </ActionCardBatch>
        </div>
      </div>
    )
  })

  const carriedRow = (p: CarriedProposal): React.JSX.Element => (
    <div key={p.toolCallId} className="flex justify-start gap-2 max-[20rem]:flex-col">
      <CyAvatar size="sm" className={ROW_AVATAR_CLASS} />
      <div className="max-w-[85%] min-w-0 max-[20rem]:w-full max-[20rem]:max-w-full">
        {isHabitCard(p) ? (
          <ProposeHabitResult
            toolCallId={p.toolCallId}
            seriesId={p.seriesId}
            proposal={p.proposal}
            outcome={p.outcome}
            append={append}
            onHabitProposed={onHabitProposed}
            onEventResolved={onEventResolved}
          />
        ) : isCheckInCard(p) ? (
          <ProposeCheckInResult
            toolCallId={p.toolCallId}
            proposal={p.checkIn}
            outcome={p.outcome}
            checkedIn={saysCheckedIn && p.checkIn.eventId === walk.eventId}
            append={append}
            onWalkCardProposed={onWalkCardProposed}
            onWalkCardDecided={onWalkCardDecided}
          />
        ) : isPlanChangeCard(p) ? (
          <ProposePlanChangeResult
            toolCallId={p.toolCallId}
            proposal={p.planChange}
            outcome={p.outcome}
            checkedIn={saysCheckedIn && p.planChange.eventId === walk.eventId}
            append={append}
            onWalkCardProposed={onWalkCardProposed}
            onWalkCardDecided={onWalkCardDecided}
          />
        ) : (
          <ProposeEventResult
            toolCallId={p.toolCallId}
            createId={p.createId}
            outcome={p.outcome}
            result={{
              title: p.title,
              date: p.date,
              start: p.start,
              end: p.end,
              description: p.description,
              recurrence: p.recurrence,
              recurrenceDays: p.recurrenceDays,
              recurrenceCount: p.recurrenceCount,
              details: p.details,
              color: p.color,
              templateName: p.templateName,
            }}
            append={append}
            onEventProposed={onEventProposed}
            onEventResolved={onEventResolved}
            inlineDayPreview={inlineDayPreview}
          />
        )}
      </div>
    </div>
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="relative min-h-0 flex-1">
        <div
          ref={logRef}
          // A Tab stop, so a keyboard can scroll the log.
          tabIndex={0}
          role="region"
          aria-label={LOG_LABEL}
          onScroll={onScroll}
          // While following, a card growing above the view must not make the browser
          // shift it: the smooth scroll undoes that shift, which reads as moving up.
          className={cn(
            'focus-visible:ring-ring h-full overflow-y-auto p-4 focus-visible:ring-2 focus-visible:ring-inset',
            !scrolledUp && '[overflow-anchor:none]',
          )}
          data-testid="chat-scroll"
        >
          <div ref={contentRef} className="space-y-4">
            {messages.length === 0 && (
              <div className="flex flex-col items-center gap-3 pt-8">
                <CyAvatar size="md" />
                <p className="text-muted-foreground text-center text-sm">
                  {walk === undefined
                    ? 'Ask me anything about your schedule.'
                    : "Let's go through this session."}
                </p>
                {startersShown && <StarterPrompts onPick={pickStarter} />}
              </div>
            )}
            {/* One list, so a card that moves down the log is not drawn anew. */}
            {[
              ...rows.slice(0, restoredAt),
              ...carried.filter((p) => p.outcome !== undefined).map(carriedRow),
              ...rows.slice(restoredAt),
              ...carried.filter((p) => p.outcome === undefined).map(carriedRow),
            ]}
            {saysCheckedIn && (
              <div className="flex justify-start gap-2">
                <CyAvatar size="sm" className={ROW_AVATAR_CLASS} />
                <div className="bg-surface-raised flex flex-wrap items-center gap-2 rounded-lg px-3 py-2">
                  <p className="text-foreground text-sm">{CHECKED_IN_NOTE}</p>
                  <Button asChild variant="outline" size="sm">
                    <Link href={`/sessions/${walk.eventId}`}>Open the session</Link>
                  </Button>
                </div>
              </div>
            )}
            {recovery ? (
              <div className="flex justify-start gap-2">
                <CyAvatar size="sm" className={ROW_AVATAR_CLASS} />
                <div className="bg-surface-raised flex items-center gap-2 rounded-lg px-3 py-2">
                  <p role="alert" className="text-destructive-text text-sm">
                    {recovery.message}
                  </p>
                  {recovery.noRetry || (recovery.action === null && !retryRefused) ? null : recovery
                      .action?.href ? (
                    // A replaced composer (zero balance) already offers this link; one is enough.
                    inputReplacement === undefined && (
                      <Button asChild variant="ghost" size="sm">
                        <Link href={recovery.action.href}>{recovery.action.label}</Link>
                      </Button>
                    )
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      // Bare calls: the click event must never reach regenerate (#486).
                      onClick={() =>
                        (recovery.action?.reload
                          ? onReload
                          : (recovery.action?.run ?? retryFromRow))()
                      }
                    >
                      {recovery.action?.label ?? RETRY_LABEL}
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              isLoading && (
                <div className="flex justify-start gap-2">
                  <CyAvatar size="sm" className={ROW_AVATAR_CLASS} />
                  <div
                    className="bg-surface-raised flex items-center gap-2 rounded-lg px-3 py-2"
                    data-testid="loading-dots"
                  >
                    <div className="flex gap-1">
                      <span className="text-muted-foreground motion-safe:animate-bounce">•</span>
                      <span className="text-muted-foreground [animation-delay:0.1s] motion-safe:animate-bounce">
                        •
                      </span>
                      <span className="text-muted-foreground [animation-delay:0.2s] motion-safe:animate-bounce">
                        •
                      </span>
                    </div>
                    {loadingNote && <LiveNote text={loadingNote} />}
                  </div>
                </div>
              )
            )}
            <div ref={bottomRef} />
          </div>
        </div>
        {scrolledUp && (
          <IconTooltip label={JUMP_TO_LATEST_LABEL}>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={JUMP_TO_LATEST_LABEL}
              onClick={jumpToLatest}
              className="bg-background absolute bottom-3 left-1/2 size-11 -translate-x-1/2 rounded-full shadow-md"
            >
              <ArrowDown className="h-4 w-4" aria-hidden />
            </Button>
          </IconTooltip>
        )}
      </div>

      {notice !== undefined && (
        <div className="border-border border-t px-3 py-2">
          <LiveNote text={notice} />
        </div>
      )}

      {inputReplacement ?? (
        // noValidate: past maxLength the browser may refuse the submit with its own
        // bubble, before the surface can say by how much the text is too long.
        <form onSubmit={handleSubmit} noValidate className="border-border border-t p-3">
          <div className="flex items-end gap-2">
            <Textarea
              ref={composerRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              aria-label={COMPOSER_LABEL}
              aria-describedby={composerNoteIds.join(' ') || undefined}
              aria-invalid={tooLong || undefined}
              maxLength={MAX_CHAT_MESSAGE_LENGTH}
              placeholder={
                walk === undefined ? 'Ask about your schedule...' : 'Say how this session went...'
              }
              rows={1}
              className="max-h-32 min-h-11 flex-1 resize-none"
            />
            <IconTooltip label={SEND_LABEL}>
              <Button
                type="submit"
                size="icon"
                disabled={isLoading || !input.trim()}
                className="size-11 shrink-0"
              >
                <Send className="h-4 w-4" aria-hidden />
                <span className="sr-only">{SEND_LABEL}</span>
              </Button>
            </IconTooltip>
          </div>
          {composerError !== undefined && (
            <p
              key={composerErrorKey}
              id={composerErrorId}
              role="alert"
              className="text-destructive-text mt-1 text-sm"
            >
              {composerError}
            </p>
          )}
          {showCounter && (
            <p
              id={counterId}
              className={cn(
                'mt-1 text-right text-xs',
                atLimit ? 'text-destructive-text' : 'text-muted-foreground',
              )}
            >
              {COUNT_FORMAT.format(input.length)} / {LIMIT_TEXT}
            </p>
          )}
          <p role="status" aria-live="polite" className="sr-only">
            {limitAnnouncement(input.length)}
          </p>
        </form>
      )}
    </div>
  )
}
