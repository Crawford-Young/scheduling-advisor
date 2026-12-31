'use client'
import * as React from 'react'
import { UserPlus } from 'lucide-react'
import {
  Button,
  Input,
  PageHeader,
  StaggerReveal,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/lib/ui'
import { AddFriendDialog, SEARCH_PLACEHOLDER } from './add-friend-dialog'
import { FriendsList } from './friends-list'
import { IncomingRequestsList, OutgoingRequestsList } from './request-lists'
import { buildRelationMap } from '@/lib/friendship-view'
import type { FriendRequestEntry, FriendUser } from '@/server/queries/friends'

// Below this many people in total a filter is a row of chrome with nothing to
// narrow; the Add friend dialog already searches everyone.
export const FILTER_MIN_TOTAL = 6

interface FriendsTabsProps {
  readonly friends: readonly FriendUser[]
  readonly incoming: readonly FriendRequestEntry[]
  readonly outgoing: readonly FriendRequestEntry[]
}

function matchesQuery(user: FriendUser, needle: string): boolean {
  if (needle === '') return true
  const name = user.name?.toLowerCase() ?? ''
  const username = user.username?.toLowerCase() ?? ''
  return name.includes(needle) || username.includes(needle)
}

export function FriendsTabs({ friends, incoming, outgoing }: FriendsTabsProps): React.JSX.Element {
  const [query, setQuery] = React.useState('')
  const [addOpen, setAddOpen] = React.useState(false)
  const addButtonRef = React.useRef<HTMLButtonElement>(null)
  const focusAddButton = (): void => addButtonRef.current?.focus()
  const returnToAddButton = (event: Event): void => {
    event.preventDefault()
    focusAddButton()
  }
  const showFilter = friends.length + incoming.length + outgoing.length >= FILTER_MIN_TOTAL
  // Once the input is gone its query must not linger (invisible filter) nor
  // return when the total climbs back; reset during render, not in an effect.
  if (!showFilter && query !== '') setQuery('')
  const needle = showFilter ? query.trim().toLowerCase() : ''
  const isFiltered = needle !== ''
  const relations = React.useMemo(
    () => buildRelationMap(friends, incoming, outgoing),
    [friends, incoming, outgoing],
  )

  return (
    <>
      <StaggerReveal className="space-y-6">
        <PageHeader
          title="Friends"
          className="max-[20rem]:flex-wrap max-[20rem]:gap-3"
          action={
            <Button
              ref={addButtonRef}
              type="button"
              className="min-h-11"
              onClick={() => setAddOpen(true)}
            >
              <UserPlus className="h-4 w-4" />
              Add friend
            </Button>
          }
        />
        <Tabs defaultValue="friends" className="space-y-4">
          <TabsList className="h-auto min-h-11 max-[20rem]:flex-wrap">
            <TabsTrigger value="friends" className="min-h-11">
              Friends
              <span className="text-muted-foreground ml-1.5 text-xs tabular-nums">
                {friends.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="requests" className="min-h-11">
              Requests
              <span className="text-muted-foreground ml-1.5 text-xs tabular-nums">
                {incoming.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="sent" className="min-h-11">
              Sent
              <span className="text-muted-foreground ml-1.5 text-xs tabular-nums">
                {outgoing.length}
              </span>
            </TabsTrigger>
          </TabsList>
          {showFilter && (
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={SEARCH_PLACEHOLDER}
              aria-label="Search friends"
              className="min-h-11"
            />
          )}
          <TabsContent value="friends">
            <FriendsList
              friends={friends.filter((f) => matchesQuery(f, needle))}
              isFiltered={isFiltered}
              onEmptied={focusAddButton}
            />
          </TabsContent>
          <TabsContent value="requests">
            <IncomingRequestsList
              requests={incoming.filter((r) => matchesQuery(r, needle))}
              isFiltered={isFiltered}
              onEmptied={focusAddButton}
            />
          </TabsContent>
          <TabsContent value="sent">
            <OutgoingRequestsList
              requests={outgoing.filter((r) => matchesQuery(r, needle))}
              isFiltered={isFiltered}
              onEmptied={focusAddButton}
            />
          </TabsContent>
        </Tabs>
      </StaggerReveal>
      {/* Conditional mount per the repo's close→reopen-freshness idiom — a
          persistently rendered dialog would serve the abandoned search on reopen. */}
      {addOpen && (
        <AddFriendDialog
          open
          onOpenChange={setAddOpen}
          relations={relations}
          onCloseAutoFocus={returnToAddButton}
        />
      )}
    </>
  )
}
