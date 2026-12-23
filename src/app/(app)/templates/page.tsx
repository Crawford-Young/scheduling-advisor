import type { Metadata } from 'next'
import { ViewTransition } from 'react'
import { StaggerReveal } from '@/lib/ui'
import { BackLink } from '@/components/layout/back-link'
import { TemplateList } from '@/components/templates/template-list'
import { backTargetFor } from '@/lib/back-link'
import { getMyTemplates } from '@/server/queries/event-templates'
import {
  createTemplate,
  deleteTemplate,
  renameTemplate,
  updateTemplate,
} from '@/server/actions/event-templates'

export const metadata: Metadata = { title: 'Templates | Cybond' }

interface TemplatesPageProps {
  readonly searchParams: Promise<{ from?: string | string[] }>
}

/**
 * Templates (#828): the session user's own event templates, made, edited,
 * renamed and deleted here. The actions go down as props, so the client list
 * never imports a server module. Templates are OWNER-ONLY
 * (docs/agents/event-templates.md); the proxy keeps this page signed-in.
 */
export default async function TemplatesPage({
  searchParams,
}: TemplatesPageProps): Promise<React.JSX.Element> {
  const back = backTargetFor((await searchParams).from)
  const templates = await getMyTemplates()

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <StaggerReveal className="mx-auto max-w-2xl space-y-4">
        {back && (
          <div>
            <BackLink href={back.href} label={back.label} />
          </div>
        )}
        <TemplateList
          heading={<h1 className="text-foreground text-2xl font-bold tracking-tight">Templates</h1>}
          templates={templates}
          createTemplate={createTemplate}
          updateTemplate={updateTemplate}
          renameTemplate={renameTemplate}
          deleteTemplate={deleteTemplate}
        />
      </StaggerReveal>
    </ViewTransition>
  )
}
