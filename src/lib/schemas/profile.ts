import { z } from 'zod'

export const PROFILE_NAME_MAX = 50
export const PROFILE_BIO_MAX = 280

// A save names only the fields it changes; at least one.
export const updateProfileSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(PROFILE_NAME_MAX).optional(),
    bio: z
      .string()
      .trim()
      .max(PROFILE_BIO_MAX)
      .transform((v) => (v === '' ? null : v))
      .optional(),
    // Display units for goal measures (cybond-specs#39); storage stays canonical.
    massUnit: z.enum(['kg', 'lb']).optional(),
    distanceUnit: z.enum(['km', 'mi']).optional(),
  })
  .refine((d) => Object.values(d).some((value) => value !== undefined), {
    message: 'Nothing to save',
  })

export type UpdateProfileInput = z.input<typeof updateProfileSchema>
