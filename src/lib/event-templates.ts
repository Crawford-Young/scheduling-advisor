import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'

// My templates (cybond-specs#31 slice 1): a person's own event templates.
// Client-safe: this module must never import `@/db` (the schema imports its
// constants). Model and rules: docs/agents/event-templates.md.

/** Longest template name, in characters. Also a CHECK on `event_templates`. */
export const MAX_TEMPLATE_NAME_LENGTH = 60
/** Longest template title: the event title cap. Also a CHECK on `event_templates`. */
export const MAX_TEMPLATE_TITLE_LENGTH = MAX_TITLE_LENGTH
/** Most templates one person can keep. Enforced in the insert, not the table. */
export const MAX_TEMPLATES = 50
