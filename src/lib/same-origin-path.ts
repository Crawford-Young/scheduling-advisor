// The one same-origin relative-path check. Pure, client-safe. A browser
// reads a leading `/\` like `//` and drops tab, CR and LF before it parses a
// URL, so `/\evil` and `/<tab>/evil` both leave the origin. The check refuses
// them and never rewrites a value: what is returned is exactly what was checked.
// `loginCallbackTarget` (`src/lib/login-callback.ts`) layers its stricter
// page-only rules on top of this.
//
// Dot segments are not refused: `/a/..//evil` passes, and a URL parser
// resolves it to the path `//evil`. That is safe only while the value stays a
// path on this origin: behind Auth.js's baseUrl prefix (the connect actions'
// `signIn` `redirectTo`, `src/server/actions/google-calendar.ts`), or resolved
// against our own origin (`/api/connect/google/callback`). Sent bare, as a
// Location or an `href`, `//evil` is another host: such a use needs
// `loginCallbackTarget` or a dot-segment check first.

/** Whitespace, C0/C1 controls and DEL anywhere, or any backslash. */
const UNSAFE_CHARS = /[\s\u0000-\u001f\u007f-\u009f\\]/

/** A path that starts with ONE `/` and can only resolve on this origin. */
export function isSameOriginPath(raw: string): boolean {
  return raw.startsWith('/') && !raw.startsWith('//') && !UNSAFE_CHARS.test(raw)
}

/** `raw` when it is a same-origin path, else `fallback`. */
export function sameOriginPathOr(raw: string, fallback: string): string {
  return isSameOriginPath(raw) ? raw : fallback
}
