/**
 * Connecting Google Calendar uses Cybond's own consent, apart from the sign-in
 * (cybond-specs#63). `googleRedirectUri()` for the production origin has to stay
 * an authorized redirect URI of the Google OAuth client. `false` is the way back:
 * new connects then go through the Auth.js sign-in, and calendars already
 * connected either way are read where they are.
 */
export const GOOGLE_OWN_CONNECT: boolean = true
