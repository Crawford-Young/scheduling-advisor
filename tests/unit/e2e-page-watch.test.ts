import { EventEmitter } from 'node:events'
import { describe, it, expect } from 'vitest'
import type { Page, Request } from '@playwright/test'
import { isActionNaming, isRouterQueued, requestLabel, watchPage } from '../e2e/support/page-watch'

const ORIGIN = 'http://localhost:3000'
const WEEK_URL = `${ORIGIN}/calendar?view=week&date=2027-08-08`
const ACTION_ID = '7f00aa11bb22cc33dd44ee55ff66778899aabbcc'
const EVENT_ID = '0b5e1c3a-1111-4222-8333-944445555666'

interface FakeRequestOptions {
  readonly method?: string
  readonly url?: string
  readonly headers?: Record<string, string>
  readonly postData?: string | null
  readonly failure?: string
}

function fakeRequest(options: FakeRequestOptions = {}): Request {
  return {
    method: () => options.method ?? 'GET',
    url: () => options.url ?? WEEK_URL,
    headers: () => options.headers ?? {},
    postData: () => options.postData ?? null,
    failure: () => (options.failure === undefined ? null : { errorText: options.failure }),
  } as unknown as Request
}

const action = (postData: string | null = null): Request =>
  fakeRequest({ method: 'POST', headers: { 'next-action': ACTION_ID }, postData })
const refresh = (): Request => fakeRequest({ headers: { rsc: '1' } })
const prefetch = (): Request =>
  fakeRequest({ headers: { rsc: '1', 'next-router-prefetch': '1' }, url: `${ORIGIN}/events` })

class FakePage extends EventEmitter {
  readonly main = { url: (): string => WEEK_URL }

  mainFrame(): unknown {
    return this.main
  }

  asPage(): Page {
    return this as unknown as Page
  }
}

/** A clock that reads `start`, then `start + step`, and so on. */
function steppingClock(start: number, step: number): () => number {
  let next = start
  return () => {
    const now = next
    next += step
    return now
  }
}

describe('requestLabel', () => {
  it('names a server action by method, kind, id and address, with its body', () => {
    expect(requestLabel(action('[{"moves":[]}]'))).toBe(
      `POST action ${ACTION_ID} /calendar?view=week&date=2027-08-08 [{"moves":[]}]`,
    )
  })

  it('names a router fetch and a prefetch apart', () => {
    expect(requestLabel(refresh())).toBe('GET rsc /calendar?view=week&date=2027-08-08')
    expect(requestLabel(prefetch())).toBe('GET rsc-prefetch /events')
  })

  it('names any other request by method and address', () => {
    expect(requestLabel(fakeRequest({ url: `${ORIGIN}/_next/static/chunk.js` }))).toBe(
      'GET other /_next/static/chunk.js',
    )
  })

  it('cuts a long body short', () => {
    const label = requestLabel(action('x'.repeat(1_000)))
    expect(label.length).toBeLessThan(400)
    expect(label.endsWith('…')).toBe(true)
  })
})

describe('isRouterQueued', () => {
  it('holds server actions and router fetches, which Next runs one at a time', () => {
    expect(isRouterQueued(action())).toBe(true)
    expect(isRouterQueued(refresh())).toBe(true)
  })

  it('leaves out prefetches and plain requests', () => {
    expect(isRouterQueued(prefetch())).toBe(false)
    expect(isRouterQueued(fakeRequest())).toBe(false)
  })
})

describe('isActionNaming', () => {
  it('matches a server action whose arguments carry the id', () => {
    expect(isActionNaming(action(`[{"moves":[{"id":"${EVENT_ID}"}]}]`), EVENT_ID)).toBe(true)
  })

  it.each([
    ['another id', action('[{"moves":[{"id":"other"}]}]')],
    ['no body', action(null)],
    ['a router fetch', fakeRequest({ headers: { rsc: '1' }, url: `${WEEK_URL}&id=${EVENT_ID}` })],
    ['a POST with no action id', fakeRequest({ method: 'POST', postData: EVENT_ID })],
  ])('refuses %s', (_name, request) => {
    expect(isActionNaming(request, EVENT_ID)).toBe(false)
  })
})

describe('watchPage', () => {
  it('logs main-frame navigations and new documents stamped, and no other frame', () => {
    const page = new FakePage()
    const watch = watchPage(page.asPage(), steppingClock(1_000, 5))
    page.emit('framenavigated', page.main)
    page.emit('framenavigated', { url: () => `${ORIGIN}/ad-frame` })
    page.emit('domcontentloaded')
    expect(watch.report()).toBe(
      [
        `+5ms framenavigated ${WEEK_URL}`,
        `+10ms domcontentloaded ${WEEK_URL}`,
        'in flight: none',
      ].join('\n'),
    )
  })

  it('keeps router-queued requests in flight until they finish or fail', () => {
    const page = new FakePage()
    const watch = watchPage(page.asPage(), () => 0)
    const move = action(`[{"id":"${EVENT_ID}"}]`)
    const reload = refresh()
    page.emit('request', move)
    page.emit('request', reload)
    page.emit('request', prefetch())
    expect(watch.inFlight()).toEqual([requestLabel(move), requestLabel(reload)])
    page.emit('requestfinished', move)
    page.emit('requestfailed', reload)
    expect(watch.inFlight()).toEqual([])
  })

  it('logs every failed request with its error, router-queued or not', () => {
    const page = new FakePage()
    const watch = watchPage(page.asPage(), () => 0)
    page.emit(
      'requestfailed',
      fakeRequest({ url: `${ORIGIN}/_next/static/a.js`, failure: 'net::ERR_ABORTED' }),
    )
    expect(watch.report()).toContain('requestfailed GET other /_next/static/a.js net::ERR_ABORTED')
  })

  it('logs router-queued requests, their status and what is still in flight', () => {
    const page = new FakePage()
    const watch = watchPage(page.asPage(), () => 0)
    const move = action('[]')
    page.emit('request', move)
    page.emit('response', { request: () => move, status: () => 200 })
    page.emit('request', refresh())
    page.emit('request', fakeRequest({ url: `${ORIGIN}/favicon.ico` }))
    page.emit('response', { request: () => fakeRequest(), status: () => 200 })
    expect(watch.report()).toBe(
      [
        `+0ms request ${requestLabel(move)}`,
        `+0ms response 200 ${requestLabel(move)}`,
        `+0ms request ${requestLabel(refresh())}`,
        'in flight:',
        `  ${requestLabel(move)}`,
        `  ${requestLabel(refresh())}`,
      ].join('\n'),
    )
  })

  it('logs console errors, page errors and notes, cut short', () => {
    const page = new FakePage()
    const watch = watchPage(page.asPage(), () => 0)
    page.emit('console', { type: () => 'log', text: () => 'ignored' })
    page.emit('console', {
      type: () => 'error',
      text: () => `Failed to fetch RSC payload for ${WEEK_URL}. ${'x'.repeat(1_000)}`,
    })
    page.emit('pageerror', new Error('boom'))
    watch.note('dragging again')
    const lines = watch.report().split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toMatch(/^\+0ms console\.error Failed to fetch RSC payload for .*…$/)
    expect(lines[0]!.length).toBeLessThan(400)
    expect(lines.slice(1)).toEqual([
      '+0ms pageerror boom',
      '+0ms note dragging again',
      'in flight: none',
    ])
  })

  it('stops logging at its cap and says how many lines it dropped', () => {
    const page = new FakePage()
    const watch = watchPage(page.asPage(), () => 0)
    for (let i = 0; i < 1_005; i++) watch.note(`n${i}`)
    const lines = watch.report().split('\n')
    expect(lines).toContain('+0ms note n999')
    expect(lines).not.toContain('+0ms note n1000')
    expect(lines).toContain('… 5 more lines dropped')
  })
})
