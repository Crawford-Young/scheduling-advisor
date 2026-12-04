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
