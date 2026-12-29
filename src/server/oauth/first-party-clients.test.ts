import { describe, expect, it } from 'vitest'
import { APP_CLIENT, APP_CLIENT_ID, APP_REDIRECT_URI } from './app-client'
import {
  API_RESOURCE,
  APP_SCOPE,
  BLOCKER_RESOURCE,
  FIRST_PARTY_SCOPES,
  MCP_RESOURCE,
  OAUTH_SCOPES,
} from './config'
import { EXTENSION_CLIENT, EXTENSION_CLIENT_ID, EXTENSION_ID } from './extension-client'
import {
  APP_ACCESS,
  firstPartyClient,
  isClientRedirect,
  isReservedRedirect,
  mayConnect,
  namesResourceOf,
  resourceOf,
  scopesAskedBy,
} from './first-party-clients'
import type { OAuthClient } from './store'

const ID = EXTENSION_ID
const REDIRECT = `https://${ID}.chromiumapp.org/cybond`

const OTHER: OAuthClient = {
  id: 'dcr_other',
  kind: 'dcr',
  clientName: 'Other',
  redirectUris: ['https://app.example/cb', REDIRECT, APP_REDIRECT_URI],
  clientUri: null,
  metadataExpiresAt: null,
}

describe('the clients of Cybond’s own', () => {
  it('are the extension and the phone app, each by its exact id', () => {
    expect(firstPartyClient(EXTENSION_CLIENT_ID)).toBe(EXTENSION_CLIENT)
    expect(firstPartyClient(APP_CLIENT_ID)).toBe(APP_CLIENT)
    expect(firstPartyClient('dcr_other')).toBeNull()
    expect(firstPartyClient(EXTENSION_CLIENT_ID.toUpperCase())).toBeNull()
    expect(firstPartyClient(APP_CLIENT_ID.toUpperCase())).toBeNull()
  })

  it('the phone app has an id no registration can be given and one redirect, in its scheme', () => {
    expect(APP_CLIENT_ID).not.toMatch(/^(?:dcr_|https:)/)
    expect(APP_CLIENT.redirectUris).toEqual(['dev.crawfordyoung.cybond:/oauth/callback'])
  })

  it('hold scopes no calendar client can', () => {
    expect(OAUTH_SCOPES.filter((scope) => FIRST_PARTY_SCOPES.includes(scope as never))).toEqual([])
  })

  it('the phone app’s tokens are for /api/v1, with its scope', () => {
    expect(APP_ACCESS).toEqual({
      clientId: APP_CLIENT_ID,
      resource: API_RESOURCE,
      scope: APP_SCOPE,
    })
  })
})

describe('mayConnect', () => {
  it.each([null, 'starter', 'comped'] as const)('the phone app on the plan %s', (plan) => {
    expect(mayConnect(APP_CLIENT_ID, plan)).toBe(true)
  })

  it.each([EXTENSION_CLIENT_ID, 'dcr_other'])('%s only on a plan', (clientId) => {
    expect(mayConnect(clientId, null)).toBe(false)
    expect(mayConnect(clientId, 'starter')).toBe(true)
  })
})

describe('isReservedRedirect', () => {
  it.each([
    REDIRECT,
    `https://${ID}.chromiumapp.org/`,
    `https://${ID}.chromiumapp.org/other?x=1`,
    `https://${ID.toUpperCase()}.CHROMIUMAPP.ORG/cybond`,
    `https://${ID}.chromiumapp.org./cybond`,
    `https://${ID}.chromiumapp.org:8443/cybond`,
    APP_REDIRECT_URI,
    'dev.crawfordyoung.cybond://oauth/callback',
    'DEV.CrawfordYoung.Cybond:/anything',
  ])('keeps %s for Cybond’s own client', (uri) => {
    expect(isReservedRedirect(uri)).toBe(true)
  })

  it.each([
    'https://app.example/cb',
    'https://aaaabbbbccccddddeeeeffffgggghhhh.chromiumapp.org/cb',
    `https://app.example/${ID}.chromiumapp.org`,
    'https://dev.crawfordyoung.cybond/oauth/callback',
    'dev.crawfordyoung.cybond2:/oauth/callback',
    'not a url',
  ])('leaves %s alone', (uri) => {
    expect(isReservedRedirect(uri)).toBe(false)
  })
})

describe('isClientRedirect', () => {
  it('takes the exact redirect of the extension from the extension only', () => {
    expect(isClientRedirect(EXTENSION_CLIENT, REDIRECT)).toBe(true)
    expect(isClientRedirect(OTHER, REDIRECT)).toBe(false)
  })

  it.each([`${REDIRECT}/`, `${REDIRECT}?a=1`, `https://${ID}.chromiumapp.org/`])(
    'refuses the near miss %s',
    (uri) => {
      expect(isClientRedirect(EXTENSION_CLIENT, uri)).toBe(false)
    },
  )

  it('takes the exact redirect of the phone app from the phone app only', () => {
    expect(isClientRedirect(APP_CLIENT, APP_REDIRECT_URI)).toBe(true)
    expect(isClientRedirect(OTHER, APP_REDIRECT_URI)).toBe(false)
    expect(isClientRedirect(EXTENSION_CLIENT, APP_REDIRECT_URI)).toBe(false)
    expect(isClientRedirect(APP_CLIENT, REDIRECT)).toBe(false)
  })

  it.each([
    'dev.crawfordyoung.cybond://oauth/callback',
    'dev.crawfordyoung.cybond:/oauth/callback/',
    'dev.crawfordyoung.cybond:/oauth/callback?a=1',
    'Dev.crawfordyoung.cybond:/oauth/callback',
    'http://127.0.0.1/oauth/callback',
  ])('refuses the phone app the near miss %s', (uri) => {
    expect(isClientRedirect(APP_CLIENT, uri)).toBe(false)
  })

  it('goes by the table, never by the list on a row that has the id', () => {
    const row = { ...APP_CLIENT, redirectUris: ['https://app.example/cb'] }
    expect(isClientRedirect(row, 'https://app.example/cb')).toBe(false)
    expect(isClientRedirect(row, APP_REDIRECT_URI)).toBe(true)
  })

  it('takes any other registered redirect as before', () => {
    expect(isClientRedirect(OTHER, 'https://app.example/cb')).toBe(true)
    expect(isClientRedirect(OTHER, 'https://app.example/cb2')).toBe(false)
  })
})

describe('scopesAskedBy', () => {
  it('gives the extension its one scope, asked for by name', () => {
    expect(scopesAskedBy(EXTENSION_CLIENT_ID, 'blocker:read')).toEqual(['blocker:read'])
    expect(scopesAskedBy(EXTENSION_CLIENT_ID, ' blocker:read ')).toEqual(['blocker:read'])
  })

  it.each([
    null,
    '',
    'cybond.read',
    'blocker:read cybond.read',
    'cybond.read blocker:read',
    'BLOCKER:READ',
  ])('refuses the extension %j', (scope) => {
    expect(scopesAskedBy(EXTENSION_CLIENT_ID, scope)).toBeNull()
  })

  it('gives the phone app its one scope and nothing else', () => {
    expect(scopesAskedBy(APP_CLIENT_ID, 'app:use')).toEqual(['app:use'])
    for (const scope of [null, '', 'cybond.read', 'app:use cybond.read', 'blocker:read']) {
      expect(scopesAskedBy(APP_CLIENT_ID, scope)).toBeNull()
    }
    expect(scopesAskedBy(EXTENSION_CLIENT_ID, 'app:use')).toBeNull()
  })

  it.each(['blocker:read', 'blocker:read cybond.read', 'app:use', 'cybond.read app:use'])(
    'refuses any other client %j',
    (scope) => {
      expect(scopesAskedBy('dcr_other', scope)).toBeNull()
    },
  )

  it('leaves every other client the calendar scopes, all of them when none is sent', () => {
    expect(scopesAskedBy('dcr_other', null)).toEqual([...OAUTH_SCOPES])
    expect(scopesAskedBy('dcr_other', 'cybond.write')).toEqual(['cybond.read', 'cybond.write'])
  })
})

describe('the resource a client is given tokens for', () => {
  it('is each own client’s endpoint, and /api/mcp for the rest', () => {
    expect(resourceOf(EXTENSION_CLIENT_ID)).toBe(BLOCKER_RESOURCE)
    expect(resourceOf(APP_CLIENT_ID)).toBe(API_RESOURCE)
    expect(resourceOf('dcr_other')).toBe(MCP_RESOURCE)
  })

  it('is the only one it may name', () => {
    expect(namesResourceOf(EXTENSION_CLIENT_ID, BLOCKER_RESOURCE)).toBe(true)
    expect(namesResourceOf(EXTENSION_CLIENT_ID, MCP_RESOURCE)).toBe(false)
    expect(namesResourceOf(APP_CLIENT_ID, API_RESOURCE)).toBe(true)
    for (const resource of [MCP_RESOURCE, BLOCKER_RESOURCE, `${API_RESOURCE}/profile`]) {
      expect(namesResourceOf(APP_CLIENT_ID, resource)).toBe(false)
    }
    expect(namesResourceOf('dcr_other', MCP_RESOURCE)).toBe(true)
    expect(namesResourceOf('dcr_other', API_RESOURCE)).toBe(false)
    expect(namesResourceOf('dcr_other', BLOCKER_RESOURCE)).toBe(false)
    expect(namesResourceOf('dcr_other', 'not a url')).toBe(false)
  })
})
