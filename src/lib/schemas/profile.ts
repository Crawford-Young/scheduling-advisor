import { z } from 'zod'

export const PROFILE_NAME_MAX = 50
export const PROFILE_BIO_MAX = 280

export const updateProfileSchema = z.object({
  name: z.string().trim().min(1).max(PROFILE_NAME_MAX),
  bio: z
    .string()
    .trim()
    .max(PROFILE_BIO_MAX)
    .transform((v) => (v === '' ? null : v)),
  // Display units for goal measures (cybond-specs#39); storage stays canonical.
  massUnit: z.enum(['kg', 'lb']).optional(),
  distanceUnit: z.enum(['km', 'mi']).optional(),
})

export type UpdateProfileInput = z.input<typeof updateProfileSchema>
