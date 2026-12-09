import { describe, expect, it } from 'vitest'
import { SITE_URL } from '@/lib/site-routes'
import { MCP_SCOPES } from '@/server/mcp/actor'
import {
  ISSUER,
  MCP_RESOURCE,
  OAUTH_SCOPES,
  isMcpResource,
  normaliseResource,
  parseScopeParam,
  scopeString,
} from './config'

describe('oauth config', () => {
  it('is its own issuer on the canonical origin, and the resource is /api/mcp there', () => {
    expect(ISSUER).toBe(SITE_URL)
    expect(MCP_RESOURCE).toBe(`${SITE_URL}/api/mcp`)
  })

  it('grants exactly the MCP tools scopes, frozen', () => {
    expect([...OAUTH_SCOPES]).toEqual([...MCP_SCOPES])
    expect(Object.isFrozen(OAUTH_SCOPES)).toBe(true)
  })
})

describe('parseScopeParam', () => {
  it('asks for all three when no scope is sent (Q3)', () => {
    expect(parseScopeParam(null)).toEqual(['cybond.read', 'cybond.write', 'cybond.checkins'])
    expect(parseScopeParam('')).toEqual(['cybond.read', 'cybond.write', 'cybond.checkins'])
    expect(parseScopeParam('   ')).toEqual(['cybond.read', 'cybond.write', 'cybond.checkins'])
  })

  it('always includes cybond.read, in canonical order, once each', () => {
    expect(parseScopeParam('cybond.checkins')).toEqual(['cybond.read', 'cybond.checkins'])
    expect(parseScopeParam('cybond.write cybond.read cybond.write')).toEqual([
      'cybond.read',
      'cybond.write',
    ])
  })

  it('refuses any scope it does not know', () => {
    expect(parseScopeParam('cybond.read openid')).toBeNull()
    expect(parseScopeParam('cybond.admin')).toBeNull()
    expect(parseScopeParam('CYBOND.READ')).toBeNull()
  })

  it('writes scopes space-delimited', () => {
    expect(scopeString(['cybond.read', 'cybond.write'])).toBe('cybond.read cybond.write')
  })
})

describe('normaliseResource', () => {
  it.each([
    [MCP_RESOURCE, MCP_RESOURCE],
    ['HTTPS://CYBOND.CRAWFORDYOUNG.DEV/api/mcp', MCP_RESOURCE],
    ['https://cybond.crawfordyoung.dev:443/api/mcp', MCP_RESOURCE],
    ['https://cybond.crawfordyoung.dev/API/MCP', 'https://cybond.crawfordyoung.dev/API/MCP'],
    ['https://cybond.crawfordyoung.dev/api/mcp#x', null],
    ['not a url', null],
  ])('%j → %j', (raw, normalised) => {
    expect(normaliseResource(raw)).toBe(normalised)
  })
})

describe('isMcpResource', () => {
  it.each([
    [MCP_RESOURCE, true],
    ['HTTPS://CYBOND.CRAWFORDYOUNG.DEV:443/api/mcp', true],
    [`${MCP_RESOURCE}#x`, false],
    [`${MCP_RESOURCE}/`, false],
    ['https://evil.example/api/mcp', false],
    ['not a url', false],
  ])('%j → %s', (raw, expected) => {
    expect(isMcpResource(raw)).toBe(expected)
  })
})
