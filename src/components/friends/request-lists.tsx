'use client'
import * as React from 'react'
import { Inbox, SearchX, Send } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { HeldButton } from '@/components/common/held-button'
import {
  acceptFriendRequest,
  declineFriendRequest,
  cancelFriendRequest,
} from '@/server/actions/friends'
import { FriendRow, friendDisplayName } from './friend-row'
import {
  FRIEND_ACTION_ERROR_CLASS,
  FRIEND_ACTION_ERROR_MESSAGE as ERROR_MESSAGE,
  useFriendRequestAction,
} from './use-friend-action'
import { useRowFocus } from './use-row-focus'
import type { FriendRequestEntry } from '@/server/queries/friends'

const NO_MATCHES = 'No matches.'

interface RequestRowProps {
  readonly request: FriendRequestEntry
  /** The request is answered: announce this and take the row's place. */
  readonly onDone: (announcement: string) => void
}

function IncomingRequestRow({ request, onDone }: RequestRowProps): React.JSX.Element {
  const { isPending, hasError, run } = useFriendRequestAction()
  const name = friendDisplayName(request)

  function handleAccept(): void {
    run(
      () => acceptFriendRequest({ friendshipId: request.friendshipId }),
      () => onDone(`You and ${name} are now friends.`),
    )
  }

  function handleDecline(): void {
    run(
      () => declineFriendRequest({ friendshipId: request.friendshipId }),
      () => onDone(`Declined ${name}'s friend request.`),
    )
  }

  return (
    <FriendRow user={request}>
      <div className="flex flex-col items-end gap-1">
        <div className="flex gap-2">
          <HeldButton
            type="button"
            className="min-h-11"
            onClick={handleAccept}
            busy={isPending}
            data-row-control
          >
            Accept
          </HeldButton>
          <HeldButton
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={handleDecline}
            busy={isPending}
          >
            Decline
          </HeldButton>
        </div>
        {hasError && (
          <p role="alert" className={FRIEND_ACTION_ERROR_CLASS}>
            {ERROR_MESSAGE}
          </p>
        )}
      </div>
    </FriendRow>
  )
}

function OutgoingRequestRow({ request, onDone }: RequestRowProps): React.JSX.Element {
  const { isPending, hasError, run } = useFriendRequestAction()

  function handleCancel(): void {
    run(
      () => cancelFriendRequest({ friendshipId: request.friendshipId }),
      () => onDone(`Canceled your request to ${friendDisplayName(request)}.`),
    )
  }

  return (
    <FriendRow user={request}>
      <div className="flex flex-col items-end gap-1">
        <HeldButton
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={handleCancel}
          busy={isPending}
          aria-label="Cancel request"
          data-row-control
        >
          Cancel
        </HeldButton>
        {hasError && (
          <p role="alert" className={FRIEND_ACTION_ERROR_CLASS}>
            {ERROR_MESSAGE}
          </p>
        )}
      </div>
    </FriendRow>
  )
}

interface RequestListProps {
  readonly requests: readonly FriendRequestEntry[]
  readonly isFiltered: boolean
  /** Where focus goes once the last row has been answered. */
  readonly onEmptied?: () => void
}

interface RequestRowsProps extends RequestListProps {
  readonly Row: React.ComponentType<RequestRowProps>
  readonly empty: React.ReactNode
}

function RequestRows({ requests, onEmptied, Row, empty }: RequestRowsProps): React.JSX.Element {
  const { listRef, announcement, leaving } = useRowFocus(
    requests.map((request) => request.friendshipId),
    onEmptied,
  )

  return (
    <div ref={listRef} className="relative">
      {requests.length === 0 ? (
        empty
      ) : (
        <div className="divide-border divide-y">
          {requests.map((request) => (
            <Row
              key={request.friendshipId}
              request={request}
              onDone={(message) => leaving(request.friendshipId, message)}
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

export function IncomingRequestsList(props: RequestListProps): React.JSX.Element {
  const { isFiltered } = props
  return (
    <RequestRows
      {...props}
      Row={IncomingRequestRow}
      empty={
        <EmptyPanel
          icon={isFiltered ? SearchX : Inbox}
          title={isFiltered ? NO_MATCHES : 'No incoming requests.'}
        />
      }
    />
  )
}

export function OutgoingRequestsList(props: RequestListProps): React.JSX.Element {
  const { isFiltered } = props
  return (
    <RequestRows
      {...props}
      Row={OutgoingRequestRow}
      empty={
        <EmptyPanel
          icon={isFiltered ? SearchX : Send}
          title={isFiltered ? NO_MATCHES : 'No sent requests.'}
        />
      }
    />
  )
}
