import * as React from 'react'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import type { RecentConversation } from '@/server/queries/conversations'

const UNTITLED = 'Untitled'
const CHECK_IN_LABEL = 'Daily check-in'

export interface RecentConversationsProps {
  readonly conversations: readonly RecentConversation[]
}

/**
 * The general /chat page (URL only) lists past conversations under its greeting:
 * each row opens its own `/chat/<id>`, so landing on `/chat` never resumes one
 * by itself. Nothing renders before the first conversation.
 */
export function RecentConversations({
  conversations,
}: RecentConversationsProps): React.JSX.Element | null {
  const headingId = React.useId()
  if (conversations.length === 0) return null
  return (
    <nav aria-labelledby={headingId} className="mx-auto w-full max-w-md pt-2">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2
          id={headingId}
          className="text-muted-foreground text-xs font-medium tracking-wide uppercase"
        >
          Recent conversations
        </h2>
        <Link
          href="/reflections"
          className="text-accent-text inline-flex min-h-11 items-center text-sm hover:underline focus-visible:underline"
        >
          All reflections
        </Link>
      </div>
      <ul className="border-border divide-border divide-y rounded-lg border">
        {conversations.map((conversation) => (
          <li key={conversation.id}>
            <Link
              href={`/chat/${conversation.id}`}
              className="hover:bg-surface-raised focus-visible:bg-surface-raised flex min-h-11 items-center gap-3 px-3 py-2"
            >
              <span className="min-w-0 flex-1">
                <span className="text-foreground block truncate text-sm font-medium">
                  {conversation.title ?? UNTITLED}
                </span>
                {conversation.type === 'check_in' && (
                  <span className="text-muted-foreground block text-xs">{CHECK_IN_LABEL}</span>
                )}
              </span>
              <ChevronRight className="text-muted-foreground h-4 w-4 shrink-0" aria-hidden="true" />
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}
