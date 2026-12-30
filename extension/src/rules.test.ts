import { describe, expect, it } from 'vitest'
import { listOf } from './test-support/lists'
import { siteAccess, staleAccess } from './access'
import { blockedPagePath, siteRules } from './rules'

const site = (domain: string) => ({ domain, titles: [] })
const NO_ACCESS: ReadonlySet<string> = new Set()

describe('siteRules', () => {
  it('sends a site the browser lets it redirect to the blocked page, main pages only', () => {
    const rules = siteRules(
      listOf([site('video.example')]),
      ['video.example'],
      new Set(['video.example']),
    )
    expect(rules).toEqual([
      {
        id: 1,
        priority: 1,
        action: {
          type: 'redirect',
          redirect: { extensionPath: '/blocked.html?site=video.example' },
        },
        condition: { requestDomains: ['video.example'], resourceTypes: ['main_frame'] },
      },
    ])
  })

  it('blocks a site without access outright, and what a page of it still open asks for', () => {
    const [page, requests, ...rest] = siteRules(
      listOf([site('video.example')]),
      ['video.example'],
      NO_ACCESS,
    )
    expect(rest).toEqual([])
    expect(page).toEqual({
      id: 1,
      priority: 1,
      action: { type: 'block' },
      condition: { requestDomains: ['video.example'], resourceTypes: ['main_frame'] },
    })
    expect(requests).toMatchObject({
      id: 2,
      action: { type: 'block' },
      condition: { initiatorDomains: ['video.example'] },
    })
    expect(requests?.condition.resourceTypes).toContain('xmlhttprequest')
    expect(requests?.condition.resourceTypes).not.toContain('main_frame')
  })

  it('leaves a listed site under another listed one to its own rule', () => {
    const list = listOf([site('example.com'), site('docs.example.com'), site('notexample.com')])
    const rules = siteRules(list, ['example.com'], NO_ACCESS)
    expect(rules[0]?.condition.excludedRequestDomains).toEqual(['docs.example.com'])
    expect(rules[1]?.condition.excludedInitiatorDomains).toEqual(['docs.example.com'])
  })

  it('numbers every rule once', () => {
    const domains = ['a.example', 'b.example', 'c.example']
    const ids = siteRules(listOf(domains.map(site)), domains, new Set(['b.example'])).map(
      ({ id }) => id,
    )
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toHaveLength(5)
  })

  it('makes no rule for nothing', () => {
    expect(siteRules(listOf([site('a.example')]), [], NO_ACCESS)).toEqual([])
  })
})

describe('site access', () => {
  it('asks for one site and its subdomains', () => {
    expect(siteAccess('video.example')).toBe('*://*.video.example/*')
  })

  it('names access to sites that left the list, and nothing the person gave another way', () => {
    const origins = [
      '*://*.kept.example/*',
      '*://*.gone.example/*',
      '*://*/*',
      'https://cybond.crawfordyoung.dev/*',
    ]
    expect(staleAccess(origins, ['kept.example'])).toEqual(['*://*.gone.example/*'])
  })
})

it('names the site in the blocked page address, never the page asked for', () => {
  expect(blockedPagePath('video.example')).toBe('/blocked.html?site=video.example')
})
