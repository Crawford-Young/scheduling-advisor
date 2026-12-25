import { z } from 'zod'
import { updateEventSchema } from './event'
import { sessionPlanSchema } from './session-plan'

/** The plan editor's save: the plan it started from (null when there was none) and the new one. */
export const saveSessionPlanSchema = z.strictObject({
  // The save goes through the event update, so it takes the ids that takes.
  eventId: updateEventSchema.shape.id,
  base: sessionPlanSchema.nullable(),
  plan: sessionPlanSchema,
})
