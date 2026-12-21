'use client'
import * as React from 'react'
import Link from 'next/link'
import { NewConversationButton } from '@/components/reflections/new-conversation-button'
import type { ConversationTitle } from '@/server/queries/conversations'

export interface ConversationListProps {
  /** The caller's listed conversations, newest first (`listConversationTitles`). */
  readonly conversations: readonly ConversationTitle[]
  /** The conversation open on this page. */
  readonly activeId: string
  /** The open conversation's title as its header shows it, so the two always agree. */
  readonly activeTitle: string
  /** Called when a row is pressed or "New conversation" opens a chat, so a sheet can close. */
  readonly onNavigate?: () => void
}

interface Row {
  readonly id: string
  readonly label: string
}

/**
 * The rows to show: the server list, with the open conversation under its live
 * title. A chat with no message yet is not on the server list; it leads while open.
 */
function rowsOf(
  conversations: readonly ConversationTitle[],
  activeId: string,
  activeTitle: string,
): readonly Row[] {
  const rows = conversations.map((c) => ({
    id: c.id,
    label: c.id === activeId ? activeTitle : (c.title ?? 'Untitled'),
  }))
  return rows.some((row) => row.id === activeId)
    ? rows
    : [{ id: activeId, label: activeTitle }, ...rows]
}

/** The /chat conversation list (#801): "New conversation", then each conversation. */
export function ConversationList({
  conversations,
  activeId,
  activeTitle,
  onNavigate,
}: ConversationListProps): React.JSX.Element {
  return (
    <nav aria-label="Conversations" className="flex min-h-0 flex-1 flex-col gap-3">
      {/* The column stretches the button to the list's width. The sheet closes
          only once the chat has opened, so a failed open's alert stays in view. */}
      <div className="flex flex-col">
        <NewConversationButton onOpened={onNavigate} />
      </div>
      <ul className="-mx-1 min-h-0 flex-1 space-y-1 overflow-y-auto px-1">
        {rowsOf(conversations, activeId, activeTitle).map((row) => (
          <li key={row.id}>
            <Link
              href={`/chat/${row.id}`}
              aria-current={row.id === activeId ? 'page' : undefined}
              onClick={onNavigate}
              className="text-foreground hover:bg-surface-raised aria-[current=page]:bg-surface-raised flex min-h-11 items-center rounded-md px-3 text-sm aria-[current=page]:font-medium"
            >
              <span className="truncate">{row.label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}
