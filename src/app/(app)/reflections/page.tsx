import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { listConversations, type ConversationRow } from '@/server/queries/conversations'
import { ConversationTable } from '@/components/reflections/conversation-table'
import { ConversationFilters } from '@/components/reflections/conversation-filters'
import { NewConversationButton } from '@/components/reflections/new-conversation-button'
import { StaggerReveal } from '@/lib/ui'
import { CheckInHashRedirect } from '@/components/reflections/check-in-hash-redirect'
import { MemberAd } from '@/components/ads/member-ad'

export const metadata: Metadata = { title: 'Reflections | Cybond' }

type ConversationType = ConversationRow['type']

const FILTER_TYPES: readonly ConversationType[] = ['check_in', 'general']

function resolveFilter(type: string | undefined): ConversationType | 'all' {
  return FILTER_TYPES.includes(type as ConversationType) ? (type as ConversationType) : 'all'
}

interface ReflectionsPageProps {
  readonly searchParams: Promise<{ type?: string; q?: string }>
}

export default async function ReflectionsPage({
  searchParams,
}: ReflectionsPageProps): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/reflections')

  const { type, q } = await searchParams
  const filter = resolveFilter(type)

  const allConversations = await listConversations()
  const conversations = allConversations
    .filter((c) => filter === 'all' || c.type === filter)
    .filter((c) => !q || (c.title ?? '').toLowerCase().includes(q.toLowerCase()))

  return (
    <>
      <CheckInHashRedirect />
      <ViewTransition enter="reveal-enter" default="none">
        {/* The hidden h1 sits outside StaggerReveal, which would wrap it in an
            in-flow box and open a space-y gap for it. */}
        <div>
          <h1 className="sr-only">Reflections</h1>
          {/* Data surface: the control row sits 16px over the table it filters.
              The day check-in (#804) and Your days (cybond-specs#55) are on /check-in. */}
          <StaggerReveal className="mx-auto max-w-5xl space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <ConversationFilters />
              <NewConversationButton />
            </div>
            <ConversationTable conversations={conversations} filtered={filter !== 'all' || !!q} />
          </StaggerReveal>
        </div>
      </ViewTransition>
      {/* Free members only (#129); outside the stagger so no-ad leaves no gap. */}
      <MemberAd />
    </>
  )
}
