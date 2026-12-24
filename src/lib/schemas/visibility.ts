import { z } from 'zod'

// Per-event/series read-visibility (Profile v2, wave visibility): who can see
// an occurrence when it surfaces on someone else's profile view.
export const visibilitySchema = z.enum(['public', 'friends', 'busy', 'private'])
export type Visibility = z.infer<typeof visibilitySchema>

// Per-detail visibility (cybond-specs#8): whether a viewer who already sees
// the event in full also sees its location and description. Omitted on a
// create means "use the owner's shareDetailsByDefault" (resolved server-side).
export const detailVisibilityShape = {
  locationVisible: z.boolean().optional(),
  descriptionVisible: z.boolean().optional(),
}

// A Duplicate's source event (the calendar's Duplicate): the server caps the
// copy's sharing at the source's current sharing (src/server/duplicate-sharing.ts).
// Untrusted: anything but an event id reads as an unknown source (null), which
// caps the copy at private with both switches off, and never fails the create.
export const duplicateSourceShape = {
  duplicateOf: z.uuid().nullable().optional().catch(null),
}
