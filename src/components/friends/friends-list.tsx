'use client'
import * as React from 'react'
import { MoreHorizontal, SearchX, Users } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/lib/ui'
import { EmptyPanel } from '@/components/common/empty-panel'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { HeldButton } from '@/components/common/held-button'
import { removeFriend } from '@/server/actions/friends'
import { FriendRow, friendDisplayName } from './friend-row'
import { RemoveFriendDialog } from './remove-friend-dialog'
import { useRowFocus } from './use-row-focus'
import {
  FRIEND_ACTION_ERROR_CLASS,
  FRIEND_ACTION_OUT_OF_DATE_MESSAGE,
  useFriendRequestAction,
} from './use-friend-action'
import type { FriendUser } from '@/server/queries/friends'

const NO_MATCHES = 'No matches.'
const NO_FRIENDS = 'No friends yet.'
const NO_FRIENDS_HINT = 'Find people via search.'

interface FriendRowItemProps {
  readonly friend: FriendUser
  readonly onPress: () => void
  /**
   * The row is about to go, or may be: announce this and take its place. No
   * `announcement` when the action got no answer.
   */
  readonly onLeaving: (announcement?: string) => void
}

function FriendRowItem({ friend, onPress, onLeaving }: FriendRowItemProps): React.JSX.Element {
  const { isPending, error, run } = useFriendRequestAction()
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [confirming, setConfirming] = React.useState(false)
  const triggerRef = React.useRef<HTMLButtonElement>(null)

  function handleMenuOpenChange(open: boolean): void {
    setMenuOpen(open && !isPending)
  }

  function handleRemove(): void {
    onPress()
    run(() => removeFriend({ friendshipId: friend.friendshipId }), {
      onDone: () => onLeaving(`Removed ${friendDisplayName(friend)} from your friends.`),
      onOutOfDate: () => onLeaving(FRIEND_ACTION_OUT_OF_DATE_MESSAGE),
      onUnconfirmed: () => onLeaving(),
    })
  }

  return (
    <FriendRow user={friend}>
      <div className="flex flex-col items-end gap-1">
        <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
          <IconTooltip label="Options">
            <DropdownMenuTrigger asChild>
              <HeldButton
                ref={triggerRef}
                type="button"
                variant="ghost"
                size="icon"
                className="size-11"
                aria-label={`Options for ${friendDisplayName(friend)}`}
                busy={isPending}
                data-row-control
              >
                <MoreHorizontal className="h-4 w-4" />
              </HeldButton>
            </DropdownMenuTrigger>
          </IconTooltip>
          {/* min-w-0 drops the library's min-w-[8rem]: with one short item the
              slack all lands on the right and reads as uncentered text. */}
          <DropdownMenuContent align="end" className="min-w-0">
            <DropdownMenuItem onSelect={() => setConfirming(true)}>Remove friend</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <RemoveFriendDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={`Remove ${friendDisplayName(friend)} from your friends?`}
          onConfirm={handleRemove}
          onReturnFocus={() => triggerRef.current?.focus()}
        />
        {error !== null && (
          <p role="alert" className={FRIEND_ACTION_ERROR_CLASS}>
            {error}
          </p>
        )}
      </div>
    </FriendRow>
  )
}

interface FriendsListProps {
  readonly friends: readonly FriendUser[]
  readonly isFiltered: boolean
  /** Where focus goes once the last row has been removed. */
  readonly onEmptied?: () => void
}

/** Renders the accepted-friends list for the /friends page's Friends tab. */
export function FriendsList({
  friends,
  isFiltered,
  onEmptied,
}: FriendsListProps): React.JSX.Element {
  const { listRef, announcement, pressed, leaving } = useRowFocus(
    friends.map((friend) => friend.friendshipId),
    onEmptied,
  )

  function renderEmpty(): React.JSX.Element {
    return isFiltered ? (
      <EmptyPanel icon={SearchX} title={NO_MATCHES} />
    ) : (
      <EmptyPanel icon={Users} title={NO_FRIENDS} description={NO_FRIENDS_HINT} />
    )
  }

  return (
    <div ref={listRef} className="relative">
      {friends.length === 0 ? (
        renderEmpty()
      ) : (
        <div className="divide-border divide-y">
          {friends.map((friend) => (
            <FriendRowItem
              key={friend.friendshipId}
              friend={friend}
              onPress={pressed}
              onLeaving={(message) => leaving(friend.friendshipId, message)}
            />
          ))}
        </div>
      )}
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </div>
  )
}
