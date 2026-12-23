import { handleGoogleCallback } from '@/auth'

/** Where Google sends the browser back after a sign-in; the address is registered with Google. */
export function GET(request: Request): Promise<Response> {
  return handleGoogleCallback(request)
}
