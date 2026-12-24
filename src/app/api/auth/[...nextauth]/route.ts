import { handlers } from '@/auth'
import { withGoogleRefusal } from '@/server/google-link-refusal'

// One Google account per person at sign-in: a refused link lands on the page
// that says so, not Auth.js's error page (src/server/google-link-refusal.ts).
export const GET = withGoogleRefusal(handlers.GET)
export const POST = withGoogleRefusal(handlers.POST)
