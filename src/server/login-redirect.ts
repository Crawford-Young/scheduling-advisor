import { loginPath } from '@/lib/login-callback'
import { redirect } from 'next/navigation'

// A plain server module (never 'use server'): the signed-out exit of a page or
// layout whose session ended after the proxy let the request through (#483).
// `loginPath` is the one validator (it drops anything but a same-origin page
// path), so a refused address gives the bare /login, never an open redirect.

/** Sends a signed-out person to /login, to come back to `path` (a path with its query). */
export function redirectToLoginAt(path: string): never {
  return redirect(loginPath(path))
}
