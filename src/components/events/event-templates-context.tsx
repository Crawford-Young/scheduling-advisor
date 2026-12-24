'use client'
import * as React from 'react'
import type { EventTemplate, SaveTemplateResult } from '@/lib/event-templates'

export interface EventTemplatesValue {
  /** The person's own templates (cybond-specs#31), offered in a one-off's editor. */
  readonly myTemplates?: readonly EventTemplate[]
  /** The `saveEventAsTemplate` server action, handed down by the page. */
  readonly saveEventAsTemplate?: (input: unknown) => Promise<SaveTemplateResult>
}

const NO_TEMPLATES: EventTemplatesValue = {}
const EventTemplatesContext = React.createContext<EventTemplatesValue>(NO_TEMPLATES)

export interface EventTemplatesProviderProps extends EventTemplatesValue {
  readonly children: React.ReactNode
}

/**
 * Hands the Events page's templates to the editor each row opens (#799), so it
 * offers what the calendar's does without every list component passing them on.
 */
export function EventTemplatesProvider({
  myTemplates,
  saveEventAsTemplate,
  children,
}: EventTemplatesProviderProps): React.JSX.Element {
  const value = React.useMemo(
    () => ({ myTemplates, saveEventAsTemplate }),
    [myTemplates, saveEventAsTemplate],
  )
  return <EventTemplatesContext value={value}>{children}</EventTemplatesContext>
}

export function useEventTemplates(): EventTemplatesValue {
  return React.use(EventTemplatesContext)
}
