/**
 * Connecting Google Calendar uses Cybond's own consent, apart from the sign-in
 * (cybond-specs#63). Before setting it to true, `googleRedirectUri()` for the
 * production origin must be an authorized redirect URI of the Google OAuth client.
 */
export const GOOGLE_OWN_CONNECT: boolean = false
