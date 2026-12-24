// Run as its own process by connections-output.pg.test.ts, which reads all it
// prints. Every write below meets a database that refuses it; each error is
// logged and printed as an unhandled one would be. Takes the person's id.

import { inspect } from 'node:util'
import { logger } from '@/lib/logger'
import { syncGoogleAccount } from '@/lib/google-account-sync'
import {
  dropGoogleGrants,
  forgetGoogleConnection,
  getConnection,
  markReconnectNeeded,
  saveAccessToken,
  saveConnection,
} from '@/server/connections/store'

const PRINT_DEPTH = 10

async function main(userId: string): Promise<void> {
  const found = await getConnection(userId, 'google')
  const read = { ...found!, refreshToken: found!.refreshToken! }
  const grant = {
    userId,
    provider: 'google',
    providerAccountId: read.providerAccountId,
    accessToken: 'plain-new-access',
    refreshToken: 'plain-new-refresh',
    expiresAt: null,
    scopes: read.scopes,
  } as const
  const writes: Readonly<Record<string, () => Promise<unknown>>> = {
    saveConnection: () => saveConnection(grant),
    saveAccessToken: () => saveAccessToken(read, 'plain-new-access', null),
    markReconnectNeeded: () => markReconnectNeeded(read),
    dropGoogleGrants: () => dropGoogleGrants(userId),
    forgetGoogleConnection: () => forgetGoogleConnection(userId),
    syncGoogleAccount: () =>
      syncGoogleAccount({
        type: 'oidc',
        provider: 'google',
        providerAccountId: read.providerAccountId,
        access_token: 'plain-new-access',
        refresh_token: 'plain-new-refresh',
        scope: read.scopes,
      }),
  }
  for (const [name, write] of Object.entries(writes)) {
    try {
      await write()
      process.stdout.write(`${name} did not fail\n`)
    } catch (error) {
      process.stdout.write(`${name} failed\n`)
      logger.error({ err: error, error }, 'A write failed')
      process.stderr.write(`${inspect(error, { depth: PRINT_DEPTH, showHidden: true })}\n`)
    }
  }
}

void main(process.argv[2]!)
