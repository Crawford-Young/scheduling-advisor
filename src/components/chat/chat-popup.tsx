'use client'
import * as React from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { Maximize2, SquarePen } from 'lucide-react'
import {
  Button,
  ChatFab,
  ChatPanel,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/lib/ui'
import { ChatSurface } from '@/components/chat/chat-surface'
import { COMPOSER_LABEL } from '@/components/chat/composer-label'
import { MIN_TOKEN_BALANCE } from '@/components/chat/min-token-balance'
import { CyAvatar } from '@/components/chat/cy-avatar'
import { ChatOptionsMenu } from '@/components/chat/chat-options-menu'
import { ChatPopupSkeleton } from '@/components/chat/chat-popup-skeleton'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { useFabPosition } from '@/components/chat/use-fab-position'
import { HIT_AREA_44_CLASS } from '@/lib/hit-area'
import { cn } from '@/lib/utils'
import { openSavesSettled } from '@/lib/chat/open-saves'
import { saveComposerDraft } from '@/lib/chat/composer-draft'
import { clearPendingProposals, writePendingProposals } from '@/lib/chat/pending-proposals'
import { setChatOpen } from '@/lib/chat/chat-open'
import {
  CONVERSATION_DELETED_EVENT,
  type ConversationDeletedDetail,
} from '@/lib/chat/conversation-deleted'
import {
  createConversation,
  getConversationMessagesAction,
  getLatestConversation,
  getReplyPendingAction,
  setConversationModel,
} from '@/server/actions/conversations'
import { getTokenBalanceAction } from '@/server/actions/tokens'
import type { ConversationMessage } from '@/server/queries/conversations'
import { normalizeTier, type ModelTier } from '@/lib/chat/model-tier-core'
import { isPhoneWidth, isPhoneWidthOnServer, subscribeToPhoneWidth } from '@/lib/phone-width'
import type { SignupDeal } from '@/lib/signup-deal'
import { REPLY_POLL_INTERVAL_MS, REPLY_POLL_LIMIT } from '@/lib/chat/reply-pending'
import { isTabHidden } from '@/lib/chat/tab-hidden'
import { noticeActionError } from '@/lib/action-error-notice'
import { openCards } from '@/lib/chat/open-cards'
import { reportError } from '@/lib/report-error'

const CHAT_ROUTE_PREFIX = '/chat'
const UNTITLED_CONVERSATION_TITLE = 'Untitled'
const DEFAULT_MODEL_TIER: ModelTier = 'sonnet'
const PANEL_ID = 'cy-chat-panel'
// A 32px header icon button with a 44px tap area from md up, so the title
// keeps the room; a full 44px box below md and on a touch screen (a tablet).
const HEADER_ICON_BUTTON_CLASS = cn(
  'h-8 w-8 max-md:size-11 pointer-coarse:size-11',
  HIT_AREA_44_CLASS,
)
const NEW_CHAT_LABEL = 'New chat'
const EXPAND_LABEL = 'Expand to full chat'
// The library's own name for ChatPanel's Close button.
const CLOSE_LABEL = 'Close panel'
// ChatPanel gives its header row (the panel's first child) no class of its own,
// nor the row's last child, which holds the actions and then Close: the panel's
// class reaches them. The bar sits a step above the panel and follows its
// rounded corners, which the panel does not clip. From md, where the boxes are
// 32px (Close 36px), the gap keeps their 44px tap areas apart; the full 44px
// boxes of a phone or a touch screen keep the library's 4px, just enough for
// Close's own overhang.
const PANEL_HEADER_CLASS = cn(
  '[&>div:first-child]:bg-surface-raised',
  '[&>div:first-child]:rounded-t-[inherit]',
  'md:not-pointer-coarse:[&>div:first-child>div:last-child]:gap-2.5',
)
// Close's library hover is the bar's own fill, so it takes the hover of the
// buttons beside it, and the same tap area (HIT_AREA_44_CLASS, spelled per child).
const PANEL_CLOSE_CLASS = cn(
  '[&>div:first-child>div:last-child>button:last-child]:hover:bg-accent',
  '[&>div:first-child>div:last-child>button:last-child]:hover:text-accent-foreground',
  '[&>div:first-child>div:last-child>button:last-child]:relative',
  '[&>div:first-child>div:last-child>button:last-child]:after:absolute',
  '[&>div:first-child>div:last-child>button:last-child]:after:top-1/2',
  '[&>div:first-child>div:last-child>button:last-child]:after:left-1/2',
  '[&>div:first-child>div:last-child>button:last-child]:after:size-11',
  '[&>div:first-child>div:last-child>button:last-child]:after:-translate-x-1/2',
  '[&>div:first-child>div:last-child>button:last-child]:after:-translate-y-1/2',
  "[&>div:first-child>div:last-child>button:last-child]:after:content-['']",
)
const EXPANDING_NOTE = 'Opening the full chat…'
const EXPAND_FAILED = "The full chat didn't open. Try again."

/** The panel's composer; null while it loads, or when there are no tokens left. */
function composerIn(panel: HTMLElement | null): HTMLTextAreaElement | null {
  return (
    panel?.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${COMPOSER_LABEL}"]`) ?? null
  )
}

interface DrawnCard {
  readonly toolCallId: string
}

interface PopupConversation {
  readonly id: string
  readonly title: string | null
}

interface OpenChatEventDetail {
  readonly prefill?: string
}

export interface ChatPopupProps {
  /** The active signup deal for the out-of-tokens note (cybond-specs#21). */
  readonly signupDeal?: SignupDeal | null
}

interface CreatedConversation {
  readonly id: string
}

export function ChatPopup({ signupDeal = null }: ChatPopupProps = {}): React.JSX.Element | null {
  const pathname = usePathname()
  const router = useRouter()

  const [isOpen, setIsOpen] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(false)
  const [conversation, setConversation] = React.useState<PopupConversation | null>(null)
  const [messages, setMessages] = React.useState<readonly ConversationMessage[]>([])
  const [tokenBalance, setTokenBalance] = React.useState(0)
  const [prefill, setPrefill] = React.useState<string | undefined>(undefined)
  const [surfaceKey, setSurfaceKey] = React.useState(0)
  const [model, setModel] = React.useState<ModelTier>(DEFAULT_MODEL_TIER)
  // #899, #872: the latest conversation's reply was still being generated
  // when the panel loaded (a reload mid-reply, cybond-specs#48).
  const [awaitingReply, setAwaitingReply] = React.useState(false)
  // The page was /chat while the panel stayed open: this chat may have gone on
  // there, so its messages are read again before they are shown.
  const [visitedChat, setVisitedChat] = React.useState(false)
  const { fabStyle, panelStyle, handlers: fabHandlers, consumeDrag } = useFabPosition()
  const fabWrapperRef = React.useRef<HTMLDivElement>(null)
  const wasOpenRef = React.useRef(false)
  const openerRef = React.useRef<HTMLElement | null>(null)
  const isPhone = React.useSyncExternalStore(
    subscribeToPhoneWidth,
    isPhoneWidth,
    isPhoneWidthOnServer,
  )

  // The lib ChatPanel only marks itself inert while closed and closes on
  // Escape; it moves no focus. The fab unmounts while the panel is open, so
  // focus goes into the panel once its content has loaded (the composer, or
  // Close when there is none: it has no tooltip to open) and back to the fab on
  // close. With no composer, focus already in the panel stays: moved to Close, a
  // second press of New chat would close the panel.
  // A remounted surface (New chat) takes focus again, so surfaceKey is a dependency.
  const isPhoneRef = React.useRef(isPhone)
  React.useEffect(() => {
    isPhoneRef.current = isPhone
  }, [isPhone])
  // Set for the one remount that follows a delete while the person is outside
  // the panel, which must not pull focus away from where they are.
  const keepFocusRef = React.useRef(false)
  React.useEffect(() => {
    const keepFocus = keepFocusRef.current
    if (!isLoading) keepFocusRef.current = false
    if (isOpen) {
      wasOpenRef.current = true
      if (isLoading || keepFocus) return
      const panel = document.getElementById(PANEL_ID)
      const composer = composerIn(panel)
      if (composer) {
        composer.focus()
        // A draft carried over goes on where it stopped.
        composer.setSelectionRange(composer.value.length, composer.value.length)
      } else if (!panel?.contains(document.activeElement)) {
        panel?.querySelector<HTMLElement>(`button[aria-label="${CLOSE_LABEL}"]`)?.focus()
      }
      return
    }
    if (!wasOpenRef.current) return
    wasOpenRef.current = false
    // On a phone the fab is hidden, so focus goes back to whatever opened the panel.
    const opener = openerRef.current
    openerRef.current = null
    if (isPhoneRef.current && opener?.isConnected) opener.focus()
    else fabWrapperRef.current?.querySelector('button')?.focus()
  }, [isOpen, isLoading, surfaceKey])

  // Published so a layout modal (the sharing setup step) waits while chat is open.
  React.useEffect(() => {
    setChatOpen(isOpen)
  }, [isOpen])
  React.useEffect(() => () => setChatOpen(false), [])

  // #179: each load takes a token; a New chat (or a newer load) bumps it, so a
  // late response never overwrites what the person started meanwhile.
  const loadTokenRef = React.useRef(0)
  // The token of the load whose balance read was last applied.
  const balanceTokenRef = React.useRef(0)
  // The balance the mounted surface seeded itself with (it reads it once), or
  // null while no surface is mounted; recorded by the effect below.
  const surfaceSeedRef = React.useRef<{ readonly key: number; readonly balance: number } | null>(
    null,
  )
  // Deleted since this page loaded: a read made before the delete may still land.
  const deletedIdsRef = React.useRef(new Set<string>())
  const loadLatest = React.useCallback(async () => {
    loadTokenRef.current += 1
    const token = loadTokenRef.current
    setIsLoading(true)
    setVisitedChat(false)
    try {
      const [latest, balance] = await Promise.all([
        getLatestConversation(),
        getTokenBalanceAction(),
      ])
      // Load tokens rise with each load, so a balance read before one already
      // applied is older and dropped.
      if (token > balanceTokenRef.current) {
        balanceTokenRef.current = token
        setTokenBalance(balance)
      }
      if (token !== loadTokenRef.current) {
        // A surface seeded below the minimum shows the Get tokens CTA, so it
        // holds no draft and no stream: remount it to see the balance just
        // read. A surface with a composer is left alone, whatever it holds.
        const seeded = surfaceSeedRef.current
        if (seeded && seeded.balance < MIN_TOKEN_BALANCE) setSurfaceKey((key) => key + 1)
        return
      }
      const latestMessages = latest ? await getConversationMessagesAction(latest.id) : []
      if (token !== loadTokenRef.current) return
      if (latest && !deletedIdsRef.current.has(latest.id)) {
        // A hand-off /chat never took. This tab still knows which cards are open.
        clearPendingProposals(latest.id)
        setConversation(latest)
        setMessages(latestMessages)
        setModel(normalizeTier(latest.model))
        setAwaitingReply(latest.replyPending)
      } else {
        setConversation(null)
        setMessages([])
        setModel(DEFAULT_MODEL_TIER)
        setAwaitingReply(false)
      }
    } catch (error) {
      // Signed out: the notice says so over an empty panel. Anything else
      // stays a failure for the caller, as before.
      if (!noticeActionError(error)) throw error
    } finally {
      if (token === loadTokenRef.current) setIsLoading(false)
    }
  }, [])

  // #899, #872, as FullPageChatLayout does for /chat: while the reply is
  // pending, re-read every REPLY_POLL_INTERVAL_MS, at most REPLY_POLL_LIMIT
  // times. Once the turn is over (or the poll gives up), the stored history
  // and the charged balance replace the surface's; it re-reads them only after
  // the lock read, so the reply that freed the lock is in them. A read that
  // fails waits for the next. Closing the panel, a New chat or a /chat route
  // (where the popup renders nothing and /chat polls itself) stops it.
  const onChatRoute = pathname.startsWith(CHAT_ROUTE_PREFIX)
  if (onChatRoute && isOpen && conversation !== null && !visitedChat) setVisitedChat(true)
  const isStale = visitedChat && !onChatRoute
  React.useEffect(() => {
    if (!isOpen || !isStale) return
    keepFocusRef.current = true
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read itself
    void loadLatest()
  }, [isOpen, isStale, loadLatest])
  const surfaceMounted = isOpen && !isLoading && !onChatRoute && !isStale
  React.useEffect(() => {
    if (!surfaceMounted) {
      surfaceSeedRef.current = null
      return
    }
    if (surfaceSeedRef.current?.key === surfaceKey) return
    surfaceSeedRef.current = { key: surfaceKey, balance: tokenBalance }
  }, [surfaceMounted, surfaceKey, tokenBalance])
  // The event and habit cards the mounted surface has drawn.
  const drawnCardsRef = React.useRef(new Set<string>())
  React.useEffect(() => {
    const drawn = drawnCardsRef.current
    return () => drawn.clear()
  }, [surfaceMounted, surfaceKey])
  const pendingConversationId =
    awaitingReply && isOpen && !onChatRoute ? conversation?.id : undefined
  React.useEffect(() => {
    if (pendingConversationId === undefined) return
    const id = pendingConversationId
    let active = true
    let polls = 0
    async function settle(): Promise<void> {
      const [stored, balance] = await Promise.all([
        getConversationMessagesAction(id),
        getTokenBalanceAction(),
      ])
      if (!active) return
      setMessages(stored)
      setTokenBalance(balance)
      setAwaitingReply(false)
    }
    async function check(last: boolean): Promise<void> {
      try {
        const pending = await getReplyPendingAction(id)
        if (!active || (pending && !last)) return
        await settle()
      } catch (error) {
        noticeActionError(error)
        if (last && active) setAwaitingReply(false)
      }
    }
    const poll = setInterval(() => {
      // A hidden tab pauses the poll; a skipped tick does not count toward the limit.
      if (isTabHidden()) return
      polls += 1
      const last = polls >= REPLY_POLL_LIMIT
      if (last) clearInterval(poll)
      void check(last)
    }, REPLY_POLL_INTERVAL_MS)
    return () => {
      active = false
      clearInterval(poll)
    }
  }, [pendingConversationId])

  const openPanel = React.useCallback(
    (detail?: OpenChatEventDetail) => {
      if (!isOpen) {
        openerRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null
        void loadLatest()
      }
      setIsOpen(true)
      setPrefill(detail?.prefill)
    },
    [isOpen, loadLatest],
  )

  React.useEffect(() => {
    function handleOpenChat(event: Event): void {
      const custom = event as CustomEvent<OpenChatEventDetail>
      openPanel(custom.detail)
    }
    window.addEventListener('open-chat', handleOpenChat)
    return () => window.removeEventListener('open-chat', handleOpenChat)
  }, [openPanel])

  // One creation at a time: a first send and an Expand share it. New chat and a
  // load move the token on, and a chat created before that is not shown.
  const creatingRef = React.useRef<{
    readonly token: number
    readonly created: ReturnType<typeof createConversation>
  } | null>(null)
  const ensureConversation = React.useCallback(async (): Promise<CreatedConversation> => {
    if (conversation) return conversation
    const token = loadTokenRef.current
    const running = creatingRef.current
    if (running?.token === token) return running.created
    const creating = { token, created: createConversation('general', model) }
    creatingRef.current = creating
    try {
      const { id } = await creating.created
      if (token === loadTokenRef.current) setConversation({ id, title: null })
      return { id }
    } finally {
      if (creatingRef.current === creating) creatingRef.current = null
    }
  }, [conversation, model])

  // A title only exists for a created conversation; the surface reports it
  // after the first exchange, so the header and the surface both see it.
  const handleTitleGenerated = React.useCallback((title: string) => {
    setConversation((current) => (current ? { ...current, title } : current))
  }, [])

  // The empty new chat, its composer holding `draft` when one is given.
  const resetToNewChat = React.useCallback((draft?: string): void => {
    // Cancel a latest-conversation load still in flight (#179).
    loadTokenRef.current += 1
    setIsLoading(false)
    setConversation(null)
    setMessages([])
    setAwaitingReply(false)
    setPrefill(draft)
    // A New chat abandons any pending proposal from the prior conversation.
    setSurfaceKey((key) => key + 1)
  }, [])

  function handleNewChat(): void {
    resetToNewChat()
  }

  // A deleted conversation refuses the next send (403), so a popup showing it
  // moves on to a new chat, taking what was typed with it.
  const shownConversationId = conversation?.id
  React.useEffect(() => {
    function handleDeleted(event: Event): void {
      const { conversationId } = (event as CustomEvent<ConversationDeletedDetail>).detail
      deletedIdsRef.current.add(conversationId)
      if (conversationId !== shownConversationId) return
      const panel = document.getElementById(PANEL_ID)
      const composer = composerIn(panel)
      // Someone typing in the panel goes on typing, and a panel still loading
      // takes focus once it shows, as after any load.
      keepFocusRef.current = !isLoading && !panel?.contains(document.activeElement)
      // With no composer yet, what the panel was opened with still stands.
      resetToNewChat(composer ? composer.value || undefined : prefill)
    }
    window.addEventListener(CONVERSATION_DELETED_EVENT, handleDeleted)
    return () => window.removeEventListener(CONVERSATION_DELETED_EVENT, handleDeleted)
  }, [shownConversationId, isLoading, prefill, resetToNewChat])

  // The Expand on its way, if any: it can wait for a card's save. Closing the
  // popup, another chat in it, another page or unmounting calls it off.
  const expandRef = React.useRef<symbol | null>(null)
  const [isExpanding, setIsExpanding] = React.useState(false)
  const [expandFailed, setExpandFailed] = React.useState(false)
  const endExpand = React.useCallback((): void => {
    expandRef.current = null
    setIsExpanding(false)
    setExpandFailed(false)
  }, [])
  React.useEffect(() => endExpand, [isOpen, surfaceKey, pathname, endExpand])

  async function handleExpand(): Promise<void> {
    if (expandRef.current !== null) return
    const expand = Symbol('expand')
    expandRef.current = expand
    setIsExpanding(true)
    setExpandFailed(false)
    try {
      const id = (await ensureConversation()).id
      // A card carried while its save is open could be confirmed a second time.
      await openSavesSettled(id)
      if (expandRef.current !== expand) return
      // What is on screen, and no more: an unfinished card drawn on an earlier
      // visit is not shown. /chat may load as a new page, which starts without
      // this tab's record, so the cards go through the storage.
      writePendingProposals(
        id,
        openCards(id).filter(
          (card) => !card.unfinished || drawnCardsRef.current.has(card.toolCallId),
        ),
      )
      // Its surface keeps no text for a conversation created just now.
      const composer = composerIn(document.getElementById(PANEL_ID))
      if (composer) saveComposerDraft(id, composer.value)
      setIsOpen(false)
      router.push(`${CHAT_ROUTE_PREFIX}/${id}`)
      endExpand()
    } catch (error) {
      if (!noticeActionError(error)) reportError(error)
      if (expandRef.current !== expand) return
      endExpand()
      setExpandFailed(true)
    }
  }

  // The prefill is used once: the next surface must not start with it again. An
  // older note about Expand is not about this send.
  const handleSent = React.useCallback((): void => {
    setPrefill(undefined)
    setExpandFailed(false)
  }, [])
  const handleCardProposed = React.useCallback(({ toolCallId }: DrawnCard): void => {
    drawnCardsRef.current.add(toolCallId)
  }, [])

  function handleModelChange(tier: ModelTier): void {
    setModel(tier)
    if (conversation) void setConversationModel(conversation.id, tier)
  }

  function handleFabClick(): void {
    if (consumeDrag()) return
    openPanel()
  }

  if (onChatRoute) return null

  const title = conversation?.title ?? UNTITLED_CONVERSATION_TITLE

  if (!isOpen) {
    return (
      <div
        ref={fabWrapperRef}
        data-testid="chat-fab-wrapper"
        className="max-md:hidden"
        style={fabStyle}
        onPointerDown={fabHandlers.onPointerDown}
        onPointerMove={fabHandlers.onPointerMove}
        onPointerUp={fabHandlers.onPointerUp}
      >
        <ChatFab
          label="Open Cy"
          icon={<CyAvatar size="fab" />}
          position={fabStyle ? 'static' : 'fixed'}
          // The fixed fab (bottom-6) rests above a page's sticky action bar
          // (component-library#251); a dragged fab lifts in useFabPosition.
          className={cn(
            'vt-cy-chat-fab border-accent bg-surface hover:bg-surface-raised border-2',
            !fabStyle && 'mb-(--sticky-action-bar-height)',
          )}
          onClick={handleFabClick}
        />
      </div>
    )
  }

  return (
    <ChatPanel
      open={isOpen}
      onOpenChange={setIsOpen}
      title="Cy assistant"
      modal={false}
      role="dialog"
      id={PANEL_ID}
      data-testid="chat-popup-panel"
      style={isPhone ? undefined : panelStyle}
      className={cn(
        PANEL_HEADER_CLASS,
        PANEL_CLOSE_CLASS,
        'vt-cy-chat-panel border-border bg-surface inset-y-auto right-6 bottom-6 h-[min(560px,calc(100dvh-5rem))] w-[min(380px,calc(100vw-3rem))] rounded-lg border shadow-xl max-md:right-4 max-md:bottom-[calc(var(--tab-bar-clearance)+0.5rem)] max-md:h-[min(560px,calc(100dvh-var(--tab-bar-clearance)-5rem))] max-md:w-[calc(100vw-2rem)]',
      )}
      header={
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {/* Below sm the header has no room for both: the title outranks the avatar. */}
          <CyAvatar size="sm" className="max-sm:hidden" />
          {/* Wraps between words, at most two lines; the tooltip holds the rest. */}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <h2
                  data-testid="chat-popup-title"
                  className="line-clamp-2 min-w-0 flex-1 text-sm leading-tight font-semibold break-words"
                >
                  {title}
                </h2>
              </TooltipTrigger>
              <TooltipContent>{title}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      }
      actions={
        <>
          {/* The panel is never wider than 380px, so the model picker sits in
              one menu and the title keeps the header. From md New chat is its
              own button; a phone's header has no room, so it joins the menu. */}
          {!isPhone && (
            <IconTooltip label={NEW_CHAT_LABEL}>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={NEW_CHAT_LABEL}
                onClick={handleNewChat}
                className={HEADER_ICON_BUTTON_CLASS}
              >
                <SquarePen className="h-4 w-4" aria-hidden="true" />
              </Button>
            </IconTooltip>
          )}
          <ChatOptionsMenu
            model={model}
            onModelChange={handleModelChange}
            onNewChat={isPhone ? handleNewChat : undefined}
          />
          <IconTooltip label={EXPAND_LABEL}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={EXPAND_LABEL}
              // aria-disabled, not disabled: a natively disabled button drops its focus.
              aria-busy={isExpanding || undefined}
              aria-disabled={isExpanding || undefined}
              onClick={() => void handleExpand()}
              className={cn(HEADER_ICON_BUTTON_CLASS, 'aria-disabled:cursor-not-allowed')}
            >
              {isExpanding ? (
                <Spinner size="sm" aria-hidden="true" />
              ) : (
                <Maximize2 className="h-4 w-4" aria-hidden="true" />
              )}
            </Button>
          </IconTooltip>
          <span role="status" className="sr-only">
            {isExpanding ? EXPANDING_NOTE : ''}
          </span>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        {expandFailed && (
          <p role="alert" className="text-destructive-text px-4 py-2 text-sm">
            {EXPAND_FAILED}
          </p>
        )}
        <div className="min-h-0 flex-1">
          {isLoading || isStale ? (
            <ChatPopupSkeleton />
          ) : (
            <ChatSurface
              key={surfaceKey}
              conversation={conversation}
              initialMessages={messages}
              initialTokenBalance={tokenBalance}
              prefill={prefill}
              onEnsureConversation={ensureConversation}
              onPrefillSent={handleSent}
              onHabitProposed={handleCardProposed}
              onEventProposed={handleCardProposed}
              onTitleGenerated={handleTitleGenerated}
              inlineDayPreview
              showStarters
              signupDeal={signupDeal}
              awaitingReply={awaitingReply}
            />
          )}
        </div>
      </div>
    </ChatPanel>
  )
}
