'use client'
import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/lib/ui'
import {
  sendFriendRequest,
  acceptFriendRequest,
  declineFriendRequest,
  cancelFriendRequest,
  removeFriend,
} from '@/server/actions/friends'
import {
  useFriendRequestAction,
  type FriendActionResult,
} from '@/components/friends/use-friend-action'
import { RemoveFriendDialog } from '@/components/friends/remove-friend-dialog'
import { HeldButton } from '@/components/common/held-button'
import { useAnnouncement } from '@/components/common/use-announcement'
import { focusFell } from '@/components/events/focus-fell'
import type { FriendshipView } from '@/lib/friendship-view'

// Phones: 44px touch targets sharing the full row; from sm, the library's
// 40px buttons sized to their labels.
const CONTROL_CLASS = 'h-11 flex-1 sm:h-10 sm:flex-none'

export type { FriendshipView }

interface FriendButtonProps {
  readonly profileUserId: string
  /** Who Accept and Decline are about, as /friends names them. */
  readonly profileName: string
  readonly view: FriendshipView
  readonly friendshipId: string | null
}

export function FriendButton({
  profileUserId,
  profileName,
  view,
  friendshipId,
}: FriendButtonProps): React.JSX.Element {
  const { isPending, error, run } = useFriendRequestAction()
  const { announcement, announce } = useAnnouncement()
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [confirming, setConfirming] = React.useState(false)
  const controlsRef = React.useRef<HTMLDivElement>(null)
  // The view a press that may have worked was made on: its control may be replaced.
  const pressedViewRef = React.useRef<FriendshipView | null>(null)

  function focusControl(): void {
    controlsRef.current?.querySelector('button')?.focus()
  }

  React.useEffect(() => {
    if (pressedViewRef.current === null || pressedViewRef.current === view) return
    pressedViewRef.current = null
    if (focusFell()) focusControl()
  })

  function perform(action: () => Promise<FriendActionResult>, message: string): void {
    announce('')
    const controlLeaving = (): void => {
      pressedViewRef.current = view
    }
    run(action, {
      onDone: () => {
        controlLeaving()
        announce(message)
      },
      // The alert below stays and says why.
      onOutOfDate: controlLeaving,
      onUnconfirmed: controlLeaving,
    })
  }

  function handleAdd(): void {
    perform(() => sendFriendRequest({ addresseeId: profileUserId }), 'Friend request sent.')
  }

  function handleCancel(): void {
    if (friendshipId !== null)
      perform(() => cancelFriendRequest({ friendshipId }), 'Friend request canceled.')
  }

  function handleAccept(): void {
    if (friendshipId !== null)
      perform(() => acceptFriendRequest({ friendshipId }), 'Friend request accepted.')
  }

  function handleDecline(): void {
    if (friendshipId !== null)
      perform(() => declineFriendRequest({ friendshipId }), 'Friend request declined.')
  }

  function handleRemove(): void {
    if (friendshipId !== null)
      perform(() => removeFriend({ friendshipId }), 'Removed from your friends.')
  }

  function handleMenuOpenChange(open: boolean): void {
    setMenuOpen(open && !isPending)
  }

  return (
    <div className="relative flex flex-col gap-1 sm:items-end">
      <div ref={controlsRef} className="flex w-full gap-2 sm:w-auto">
        {view === 'none' && (
          <HeldButton type="button" className={CONTROL_CLASS} onClick={handleAdd} busy={isPending}>
            Add friend
          </HeldButton>
        )}
        {view === 'outgoing' && (
          <HeldButton
            type="button"
            variant="outline"
            className={CONTROL_CLASS}
            onClick={handleCancel}
            busy={isPending}
          >
            Cancel request
          </HeldButton>
        )}
        {view === 'incoming' && (
          <>
            <HeldButton
              type="button"
              className={CONTROL_CLASS}
              onClick={handleAccept}
              busy={isPending}
              aria-label={`Accept ${profileName}'s friend request`}
            >
              Accept
            </HeldButton>
            <HeldButton
              type="button"
              variant="outline"
              className={CONTROL_CLASS}
              onClick={handleDecline}
              busy={isPending}
              aria-label={`Decline ${profileName}'s friend request`}
            >
              Decline
            </HeldButton>
          </>
        )}
        {view === 'friends' && (
          <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
            <DropdownMenuTrigger asChild>
              <HeldButton
                type="button"
                variant="outline"
                className={CONTROL_CLASS}
                busy={isPending}
              >
                Friends
                {/* The label alone states the relationship and reads as an inert
                    status pill — the caret is what says actions live behind it. */}
                <ChevronDown className="h-4 w-4" />
              </HeldButton>
            </DropdownMenuTrigger>
            {/* min-w-0 drops the library's min-w-[8rem]: with one short item the
                slack all lands on the right and reads as uncentered text. */}
            <DropdownMenuContent align="end" className="min-w-0">
              <DropdownMenuItem onSelect={() => setConfirming(true)}>
                Remove friend
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <RemoveFriendDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Remove this friend?"
        onConfirm={handleRemove}
        onReturnFocus={focusControl}
      />
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {error !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
    </div>
  )
}
