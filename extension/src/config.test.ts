// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SITE_URL } from '@/lib/site-routes'
import * as server from '@/server/oauth/config'
import {
  EXTENSION_CLIENT_ID,
  EXTENSION_ID,
  EXTENSION_PUBLIC_KEY,
  EXTENSION_REDIRECT_URI,
  extensionIdOf,
} from '@/server/oauth/extension-client'
import * as config from './config'
import { ORIGIN } from './origin'
import { PLAN_LAPSED } from './server'
import { EXTENSION_ID as FAKE_ID } from './test-support/fake-chrome'

const ROOT = path.resolve(import.meta.dirname, '../..')
const manifest = JSON.parse(
  readFileSync(path.join(ROOT, 'extension/static/manifest.json'), 'utf8'),
) as Record<string, unknown>

describe('the extension and its OAuth client on the server', () => {
  it('share one id, one redirect, one client, one scope and one resource', () => {
    expect(manifest.key).toBe(EXTENSION_PUBLIC_KEY)
    expect(extensionIdOf(String(manifest.key))).toBe(EXTENSION_ID)
    expect(FAKE_ID).toBe(EXTENSION_ID)
    expect(`https://${EXTENSION_ID}.chromiumapp.org/${config.REDIRECT_PATH}`).toBe(
      EXTENSION_REDIRECT_URI,
    )
    expect(config.CLIENT_ID).toBe(EXTENSION_CLIENT_ID)
    expect(config.SCOPE).toBe(server.BLOCKER_SCOPE)
    expect(config.RESOURCE).toBe(server.BLOCKER_RESOURCE)
    expect(config.ISSUER).toBe(server.ISSUER)
  })

  it('talks to the live app alone', () => {
    expect(ORIGIN).toBe(SITE_URL)
    expect(manifest.host_permissions).toEqual([`${SITE_URL}/*`])
    expect(config.CYBOND_ACCESS).toBe(`${SITE_URL}/*`)
    expect(config.LIST_URL).toBe(config.RESOURCE)
  })

  it('knows the words the token endpoint uses for a lapsed plan', () => {
    const endpoint = readFileSync(path.join(ROOT, 'src/server/oauth/token-endpoint.ts'), 'utf8')
    expect(endpoint).toContain(`'${PLAN_LAPSED}'`)
  })
})

describe('the manifest', () => {
  it('asks for these permissions and no others', () => {
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.permissions).toEqual(['alarms', 'declarativeNetRequest', 'identity', 'storage'])
    expect(manifest.optional_host_permissions).toEqual(['*://*/*'])
    expect(manifest).not.toHaveProperty('optional_permissions')
    expect(manifest).not.toHaveProperty('content_scripts')
    expect(manifest).not.toHaveProperty('externally_connectable')
  })

  it('runs its own scripts alone, reaches Cybond alone and is framed by nothing', () => {
    const { extension_pages: policy } = manifest.content_security_policy as Record<string, string>
    expect(policy?.split('; ')).toEqual([
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self'",
      `connect-src ${SITE_URL}`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ])
  })

  it('lets a site reach the blocked page alone, at an address it cannot know', () => {
    expect(manifest.web_accessible_resources).toEqual([
      { resources: ['blocked.html'], matches: ['<all_urls>'], use_dynamic_url: true },
    ])
  })
})
