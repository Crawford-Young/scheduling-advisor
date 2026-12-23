import { z } from 'zod'

// What a browser answers a passkey request with (WebAuthn's JSON forms).
// Unknown fields are dropped; the library in src/server/mfa/passkeys.ts checks
// what these say, so only shape and size are held here.

const MAX_ID_LENGTH = 1_500
const MAX_FIELD_LENGTH = 20_000
const MAX_TRANSPORTS = 10

const id = z.base64url().min(1).max(MAX_ID_LENGTH)
const field = z.base64url().min(1).max(MAX_FIELD_LENGTH)

const credential = {
  id,
  rawId: id,
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['cross-platform', 'platform']).optional(),
  // Nothing here asks for an extension, so none is read.
  clientExtensionResults: z.unknown().transform(() => ({})),
}

export const passkeyRegistrationSchema = z.object({
  ...credential,
  response: z.object({
    clientDataJSON: field,
    attestationObject: field,
    transports: z
      .array(z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']))
      .max(MAX_TRANSPORTS)
      .optional()
      // A way of connecting this list does not know is no reason to refuse the passkey.
      .catch(undefined),
  }),
})

export const passkeyAnswerSchema = z.object({
  ...credential,
  response: z.object({
    clientDataJSON: field,
    authenticatorData: field,
    signature: field,
    userHandle: field.optional().catch(undefined),
  }),
})
