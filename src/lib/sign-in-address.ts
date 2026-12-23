import { z } from 'zod'

/** The longest address an email can be sent to (RFC 5321). */
const MAX_ADDRESS_LENGTH = 254

/** An address someone types to sign in, as it is looked up and stored: trimmed, in lower case. */
export const signInAddress = z.string().trim().toLowerCase().max(MAX_ADDRESS_LENGTH).pipe(z.email())
