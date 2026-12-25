import type { Metadata } from 'next'
import { ViewTransition } from 'react'
import { unstable_rethrow } from 'next/navigation'
import { StaggerReveal } from '@/lib/ui'
import { BackLink } from '@/components/layout/back-link'
import { OfficialTemplateBrowser } from '@/components/templates/official-template-browser'
import { logger } from '@/lib/logger'
import { createTemplate } from '@/server/actions/event-templates'
import { getMyGearNames } from '@/server/queries/gear'

export const metadata: Metadata = { title: 'Browse templates | Cybond' }

/** The names of the session user's gear. A failed read marks no template. */
async function ownGearNames(): Promise<string[]> {
  try {
    return await getMyGearNames()
  } catch (error) {
    unstable_rethrow(error)
    logger.error({ error }, 'browse templates gear read failed')
    return []
  }
}

/**
 * Browse templates: Cybond's own templates (`src/lib/official-templates.ts`), to
 * preview, copy into the person's templates or use for a new event. The proxy
 * keeps this page signed-in (docs/agents/event-templates.md).
 */
export default async function BrowseTemplatesPage(): Promise<React.JSX.Element> {
  const ownedGear = await ownGearNames()
  return (
    <ViewTransition enter="reveal-enter" default="none">
      <StaggerReveal className="mx-auto max-w-2xl space-y-4">
        <div>
          <BackLink href="/templates" label="Templates" />
        </div>
        <h1 className="text-foreground text-2xl font-bold tracking-tight">Browse templates</h1>
        <OfficialTemplateBrowser ownedGear={ownedGear} createTemplate={createTemplate} />
      </StaggerReveal>
    </ViewTransition>
  )
}
