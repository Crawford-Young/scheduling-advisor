// Where `/login` sends a person after sign-in (cybond-specs#37, design note
// §10). Pure, client-safe. `callbackUrl` is attacker-controlled, so it is
// honoured ONLY as a same-origin relative path to the OAuth authorize
// endpoint with a query; anything else lands on the home page as before. The
// authorize route writes its callbackUrl with `URLSearchParams`, which
// percent-encodes every `/`, `:` and `\`, so a real one never holds `//` or a
// backslash and refusing both costs nothing.

export const DEFAULT_LOGIN_REDIRECT = '/'

const AUTHORIZE_PREFIX = '/oauth/authorize?'
/** Far above a real authorize URL (redirect URI ≤ 2048, state ≤ 512), far below abuse. */
const MAX_CALLBACK_LENGTH = 4096
/** Whitespace, C0/C1 controls, DEL, a backslash or a fragment. */
const UNSAFE = /[\s\u0000-\u001f\u007f-\u009f\\#]/

export function loginCallbackTarget(raw: string | readonly string[] | undefined): string {
  if (typeof raw !== 'string' || raw.length > MAX_CALLBACK_LENGTH) return DEFAULT_LOGIN_REDIRECT
  if (!raw.startsWith(AUTHORIZE_PREFIX) || raw.includes('//') || UNSAFE.test(raw)) {
    return DEFAULT_LOGIN_REDIRECT
  }
  return raw
}
