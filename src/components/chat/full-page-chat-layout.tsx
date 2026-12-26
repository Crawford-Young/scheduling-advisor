'use client'
import * as React from 'react'
import { Panel, Group, Separator } from 'react-resizable-panels'
import { useRouter } from 'next/navigation'
import { ChatHeader } from '@/components/chat/chat-header'
import { ChatSurface } from '@/components/chat/chat-surface'
import { ConversationList } from '@/components/chat/conversation-list'
import { SchedulePanel, type ScheduleState } from '@/components/chat/schedule-panel'
import type { AppEvent, EventProposal, CreatedEvent } from '@/components/chat/tool-result-renderer'
import type { ConversationRow, ConversationTitle } from '@/server/queries/conversations'
import type { ConversationMessage } from '@/server/queries/conversations'
import { setConversationModel } from '@/server/actions/conversations'
import {
  clearPendingProposals,
  readPendingProposals,
  type CarriedProposal,
} from '@/lib/chat/pending-proposals'
import type { WalkOfChat } from '@/lib/chat/session-walk'
import { weekParamFromDate } from '@/lib/calendar-week-param'
import { normalizeTier, type ModelTier } from '@/lib/chat/model-tier-core'
import { Sheet, SheetContent, SheetTitle, type CalendarEvent } from '@/lib/ui'
import type { SignupDeal } from '@/lib/signup-deal'
import { isPhoneWidth, isPhoneWidthOnServer, subscribeToPhoneWidth } from '@/lib/phone-width'
import { REPLY_POLL_INTERVAL_MS, REPLY_POLL_LIMIT } from '@/lib/chat/reply-pending'
import { isTabHidden } from '@/lib/chat/tab-hidden'

const ENTITY_COLOR: Record<'habit' | 'goal' | 'event', CalendarEvent['color']> = {
  habit: 'green',
  goal: 'amber',
  event: 'default',
}

// Resizable-panel layout. Sizes MUST be percentage STRINGS: react-resizable-panels
// v4 parses a bare number as PIXELS (bt() -> [n, 'px']), so minSize={40} is a 40px
// floor (chat drags basically closed) and 'px' min+max over-constrains the solver
// and freezes the drag. As '%' strings, minSize on BOTH panels bounds the drag both
// ways (schedule's 25% floor caps the chat at 75%, the chat's 40% floor caps the
// schedule at 60%) — a drag can never collapse either panel.
// `defaultLayout` is a flexGrow map (unitless ratios) keyed by panel id — it seeds
// the split at SSR so the panels render at 60/40 immediately instead of flashing as
// slivers until the client measures.
// A chat with no message and no title yet is headed as new until its first exchange titles it.
const NEW_CHAT_TITLE = 'New chat'
/** The header's own name for a chat with messages and no title yet. */
const UNTITLED = 'Untitled'
const CHAT_PANEL_ID = 'chat-panel'
const SCHEDULE_PANEL_ID = 'schedule-panel'
const CHAT_DEFAULT_SIZE = '60%'
const SCHEDULE_DEFAULT_SIZE = '40%'
const CHAT_MIN_SIZE = '40%'
const SCHEDULE_MIN_SIZE = '25%'
const CHAT_FLEX_GROW = 60
const SCHEDULE_FLEX_GROW = 40
const DEFAULT_PANEL_LAYOUT: Record<string, number> = {
  [CHAT_PANEL_ID]: CHAT_FLEX_GROW,
  [SCHEDULE_PANEL_ID]: SCHEDULE_FLEX_GROW,
}

function buildIsoDateTime(date?: string, time?: string): string {
  // Today in the viewer's own zone: a UTC date string is tomorrow in the evening west of UTC.
  const d = date ?? weekParamFromDate(new Date())
  const t = time ?? '00:00'
  return `${d}T${t}:00`
}

function addOneHour(iso: string): string {
  return new Date(new Date(iso).getTime() + 60 * 60 * 1_000).toISOString()
}

/** Local-wall-clock ISO from a `YYYY-MM-DD` date + `HH:MM` time — matches the confirm path. */
function proposalIso(date: string, time: string): string {
  const [y, mo, d] = date.split('-').map(Number)
  const [h, m] = time.split(':').map(Number)
  return new Date(y!, mo! - 1, d!, h!, m!).toISOString()
}

/** `YYYY-MM-DD` for the Sunday that starts the local week containing `date`. */
function weekStartOf(date: string): string {
  const [y, mo, d] = date.split('-').map(Number)
  const dt = new Date(y!, mo! - 1, d!)
  dt.setDate(dt.getDate() - dt.getDay())
  const yyyy = dt.getFullYear()
  const mm = String(dt.getMonth() + 1).padStart(2, '0')
  const dd = String(dt.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

export interface FullPageChatLayoutProps {
  readonly conversation: ConversationRow
  readonly initialMessages: readonly ConversationMessage[]
  readonly tokenBalance: number
  /** The active signup deal for the out-of-tokens note (cybond-specs#21). */
  readonly signupDeal?: SignupDeal | null
  /** Seeds the composer (the day reflection, cybond-specs#29); the user sends it. */
  readonly prefill?: string
  /**
   * Cy's reply to the newest user turn is still being generated at the server
   * (a reload mid-reply, cybond-specs#48). Re-read on every page refresh.
   */
  readonly replyPending?: boolean
  /** The caller's other conversations for the list (#801), newest first. */
  readonly conversations?: readonly ConversationTitle[]
  /** The session a walk-through is for (cybond-specs#5). */
  readonly walk?: WalkOfChat
}

export function FullPageChatLayout({
  conversation,
  initialMessages,
  tokenBalance: initialBalance,
  signupDeal,
  prefill,
  replyPending = false,
  conversations = [],
  walk,
}: FullPageChatLayoutProps): React.JSX.Element {
  const router = useRouter()
  // #48: only a reply pending when the page loaded is waited for, and only
  // until a re-read finds it landed or the poll gives up. A later re-read that
  // finds this page's own live turn pending never re-arms it: the live stream
  // already shows that turn.
  const [awaitingReply, setAwaitingReply] = React.useState(replyPending)
  if (awaitingReply && !replyPending) setAwaitingReply(false)
  React.useEffect(() => {
    if (!awaitingReply) return
    let refreshes = 0
    const poll = setInterval(() => {
      // A hidden tab pauses the poll; a skipped tick does not count toward the limit.
      if (isTabHidden()) return
      router.refresh()
      refreshes += 1
      if (refreshes < REPLY_POLL_LIMIT) return
      clearInterval(poll)
      setAwaitingReply(false)
    }, REPLY_POLL_INTERVAL_MS)
    return () => clearInterval(poll)
  }, [awaitingReply, router])
  const isPhone = React.useSyncExternalStore(
    subscribeToPhoneWidth,
    isPhoneWidth,
    isPhoneWidthOnServer,
  )
  const [model, setModel] = React.useState<ModelTier>(normalizeTier(conversation.model))
  const conversationId = conversation.id
  // Seeded from the row; ChatSurface reports the auto-generated title after the
  // first exchange so the header stops reading "Untitled" without a reload.
  const [title, setTitle] = React.useState<string | null>(conversation.title)
  const headerTitle = title ?? (initialMessages.length === 0 ? NEW_CHAT_TITLE : null)
  // The list sheet below xl; a navigation closes it at once, before the next page renders.
  const [listOpen, setListOpen] = React.useState(false)
  // No weekStart until a tool or proposal names one: ClientWeekCalendar then
  // opens on the viewer's own current week (a UTC date substring is the wrong
  // day near midnight away from UTC — issue #98's class).
  const [scheduleState, setScheduleState] = React.useState<ScheduleState>({
    visible: false,
    events: [],
  })
  // Bumped on every scheduleState mutation so WeekCalendarView re-seeds from the
  // fresh events prop — it renders only from internal state seeded once per token
  // identity (AGENTS.md WeekCalendarView resyncToken entry).
  const [resyncToken, setResyncToken] = React.useState(0)
  // Proposals carried across the popup → /chat expand handoff. Read once on mount
  // (never a useState initializer — reading sessionStorage during render diverges
  // from SSR and triggers a hydration mismatch, the fab-hydration trap). The ref
  // guard keeps StrictMode's dev double-invoke from dropping the carried set.
  const [carriedProposals, setCarriedProposals] = React.useState<readonly CarriedProposal[]>([])
  const hydratedRef = React.useRef(false)

  React.useEffect(() => {
    if (hydratedRef.current) return
    hydratedRef.current = true
    const carried = readPendingProposals(conversationId)
    // Deliberate post-mount browser read (sessionStorage). Reading during render
    // would diverge from the server render (window undefined there) and trigger a
    // hydration mismatch that drops the carried proposals — the fab-hydration
    // trap. The single extra render is the accepted empty->carried settle, so the
    // set-state-in-effect guidance is waived here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (carried.length) setCarriedProposals(carried)
    clearPendingProposals(conversationId)
  }, [conversationId])

  function bumpResync(): void {
    setResyncToken((t) => t + 1)
  }

  function handleModelChange(tier: ModelTier): void {
    setModel(tier)
    void setConversationModel(conversationId, tier)
  }

  function handleScheduleUpdate(weekStart: string, events: readonly AppEvent[]): void {
    const calEvents: CalendarEvent[] = events.map((e) => ({
      id: e.id,
      title: e.title,
      start: e.start,
      end: e.end,
      color:
        e.type === 'task'
          ? 'blue'
          : e.type === 'goal'
            ? 'amber'
            : e.type === 'habit'
              ? 'green'
              : 'default',
    }))
    setScheduleState({ visible: true, weekStart, events: calEvents })
    bumpResync()
  }

  function handleItemConfirmed(
    action: string,
    entityType: 'habit' | 'goal' | 'event',
    date?: string,
    time?: string,
  ): void {
    const start = buildIsoDateTime(date, time)
    const event: CalendarEvent = {
      id: crypto.randomUUID(),
      title: action,
      start,
      end: addOneHour(start),
      color: ENTITY_COLOR[entityType],
    }
    setScheduleState((prev) => ({ ...prev, visible: true, events: [...prev.events, event] }))
    bumpResync()
  }

  function handleEventProposed(p: EventProposal): void {
    // TODO(recurrence): show all in-week occurrences as ghosts. v1 keeps the
    // single anchor-day violet ghost; a recurring proposal (p.recurrence set)
    // still renders one ghost here. Confirming it creates a series, which
    // resolves with no `created` row, so handleEventResolved just drops the ghost.
    const ghost: CalendarEvent = {
      id: p.toolCallId,
      title: p.title,
      start: proposalIso(p.date, p.start),
      end: proposalIso(p.date, p.end),
      color: 'violet',
    }
    setScheduleState((prev) => {
      // Idempotent per toolCallId: the tool-result mount effect can re-notify on
      // each stream delta; a second ghost with the same id would collide keys in
      // WeekCalendarView. Skip the duplicate append.
      if (prev.events.some((e) => e.id === ghost.id)) return prev
      return {
        visible: true,
        weekStart: weekStartOf(p.date),
        events: [...prev.events, ghost],
      }
    })
    bumpResync()
  }

  function handleEventResolved(
    toolCallId: string,
    outcome: 'confirmed' | 'denied',
    created?: CreatedEvent,
  ): void {
    setScheduleState((prev) => {
      // The real event goes too: a card drawn again can report it a second time.
      const withoutGhost = prev.events.filter((e) => e.id !== toolCallId && e.id !== created?.id)
      if (outcome === 'confirmed' && created) {
        const real: CalendarEvent = {
          id: created.id,
          title: created.title,
          start: created.start,
          end: created.end,
          color: 'default',
        }
        return { ...prev, events: [...withoutGhost, real] }
      }
      return { ...prev, events: withoutGhost }
    })
    bumpResync()
  }

  function conversationList(onNavigate?: () => void): React.JSX.Element {
    return (
      <ConversationList
        conversations={conversations}
        activeId={conversationId}
        activeTitle={headerTitle ?? UNTITLED}
        onNavigate={onNavigate}
      />
    )
  }

  return (
    <div className="flex h-full">
      {/* From xl the list is a column beside the chat; below xl, a sheet. */}
      <div className="border-border hidden w-60 shrink-0 flex-col border-r pr-3 xl:flex">
        {conversationList()}
      </div>
      <Sheet open={listOpen} onOpenChange={setListOpen}>
        <SheetContent side="left" aria-describedby={undefined}>
          <SheetTitle>Conversations</SheetTitle>
          {conversationList(() => setListOpen(false))}
        </SheetContent>
      </Sheet>
      <div className="flex min-w-0 flex-1 flex-col">
        <ChatHeader
          title={headerTitle}
          onBack={() => router.push('/reflections')}
          model={model}
          onModelChange={handleModelChange}
          onOpenConversations={() => setListOpen(true)}
        />
        <Group orientation="horizontal" className="flex-1" defaultLayout={DEFAULT_PANEL_LAYOUT}>
          <Panel id={CHAT_PANEL_ID} defaultSize={CHAT_DEFAULT_SIZE} minSize={CHAT_MIN_SIZE}>
            <div className="flex h-full flex-col overflow-hidden">
              <ChatSurface
                conversation={{ id: conversationId, title }}
                initialMessages={initialMessages}
                initialTokenBalance={initialBalance}
                onScheduleUpdate={handleScheduleUpdate}
                onItemConfirmed={handleItemConfirmed}
                onEventProposed={handleEventProposed}
                onEventResolved={handleEventResolved}
                carriedProposals={carriedProposals}
                inlineDayPreview={isPhone}
                onTitleGenerated={setTitle}
                signupDeal={signupDeal}
                prefill={prefill}
                awaitingReply={awaitingReply}
                walk={walk}
              />
            </div>
          </Panel>
          {/* No schedule column until Cy shows a week or proposes a time (no empty
            "Schedule preview" panel), and never on phones: Panel puts className
            on an inner div, so `hidden` alone left an empty 40% column. The chat
            Panel stays first, so the live ChatSurface never remounts. */}
          {!isPhone && scheduleState.visible && (
            <>
              <Separator className="bg-border hover:bg-border/80 hidden w-1 cursor-col-resize transition-colors hover:w-1 md:block" />
              <Panel
                id={SCHEDULE_PANEL_ID}
                defaultSize={SCHEDULE_DEFAULT_SIZE}
                minSize={SCHEDULE_MIN_SIZE}
                className="hidden md:flex"
              >
                <SchedulePanel state={scheduleState} resyncToken={resyncToken} />
              </Panel>
            </>
          )}
        </Group>
      </div>
    </div>
  )
}
