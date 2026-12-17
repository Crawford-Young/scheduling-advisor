/**
 * Runs once per server instance, before it serves a request (#833). Unpacks
 * the APP_SECRETS bundle into process.env, because Auth.js, the Google
 * Calendar service and the cron handler read it directly per request, not
 * through src/env.ts. Node.js only: the proxy runs on Node.js too, and the
 * app has no Edge code.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { unpackSecretBundle } = await import('@/lib/secret-bundle')
    unpackSecretBundle()
  }
}
