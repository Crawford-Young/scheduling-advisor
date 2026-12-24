// @vitest-environment node
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendNotification } from 'web-push'
import { isAllowedPushEndpoint, pushEndpointHost } from '@/lib/push-endpoint'

/** Endpoints shaped like the ones browsers hand out. */
const REAL_ENDPOINTS = [
  'https://fcm.googleapis.com/fcm/send/dXzM0Z:APA91bGxT-3k_9q',
  'https://fcm.googleapis.com/wp/dXzM0Z:APA91bGxT-3k_9q',
  'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABl_x-Y',
  'https://web.push.apple.com/QGx8mJ2-Pzq_uUvK',
  'https://wns2-by3p.notify.windows.com/w/?token=BQYAAAC%2bxy%2fz%3d%3d',
]

describe('isAllowedPushEndpoint', () => {
  it.each(REAL_ENDPOINTS)('allows %s', (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(true)
  })

  it('allows a subdomain several labels deep', () => {
    expect(isAllowedPushEndpoint('https://a.b-1.push.apple.com/x')).toBe(true)
  })

  it.each([
    ['another host', 'https://push.example.com/x'],
    ['a sibling of an exact host', 'https://storage.googleapis.com/x'],
    ['a subdomain of an exact host', 'https://a.fcm.googleapis.com/x'],
    ['a subdomain of the other exact host', 'https://a.updates.push.services.mozilla.com/x'],
    ['the bare Apple domain', 'https://push.apple.com/x'],
    ['the bare Windows domain', 'https://notify.windows.com/x'],
    ['the Apple domain behind an empty label', 'https://.push.apple.com/x'],
    ['an empty label in the middle', 'https://a..push.apple.com/x'],
    ['a label that is not a host name', 'https://a_b.push.apple.com/x'],
    ['a wildcard label', 'https://*.push.apple.com/x'],
    ['a label ending in a hyphen', 'https://a-.push.apple.com/x'],
    ['a prefix lookalike', 'https://evilpush.apple.com/x'],
    ['a Windows prefix lookalike', 'https://evilnotify.windows.com/x'],
    ['an exact-host prefix lookalike', 'https://evilfcm.googleapis.com/x'],
    ['a suffix lookalike', 'https://push.apple.com.evil.test/x'],
    ['an Apple subdomain suffix lookalike', 'https://web.push.apple.com.evil.test/x'],
    ['a Windows subdomain suffix lookalike', 'https://a.notify.windows.com.evil.test/x'],
    ['an exact-host suffix lookalike', 'https://fcm.googleapis.com.evil.test/x'],
    ['a dot swapped for another character', 'https://fcm-googleapis.com/x'],
    ['an IPv4 literal', 'https://169.254.169.254/x'],
    ['an IPv6 literal', 'https://[::1]/x'],
    ['localhost', 'https://localhost/x'],
  ])('refuses %s', (_name, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false)
  })

  it.each([
    ['http', 'http://fcm.googleapis.com/x'],
    ['another special scheme', 'wss://fcm.googleapis.com/x'],
    ['a non-special scheme', 'push://fcm.googleapis.com/x'],
    ['another port', 'https://fcm.googleapis.com:8443/x'],
    ['the http port', 'https://web.push.apple.com:80/x'],
    ['a username', 'https://user@fcm.googleapis.com/x'],
    ['a password', 'https://:pass@fcm.googleapis.com/x'],
    ['no URL at all', 'not-a-url'],
    ['an empty string', ''],
  ])('refuses %s', (_name, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false)
  })

  it.each([
    ['the allowed host as a username', 'https://fcm.googleapis.com@evil.test/x'],
    ['the allowed host as credentials', 'https://fcm.googleapis.com:443@evil.test/x'],
    ['the allowed host in the path', 'https://evil.test/fcm.googleapis.com'],
    ['the allowed host in the query', 'https://evil.test/?x=.push.apple.com'],
    ['the allowed host in the fragment', 'https://evil.test/#.push.apple.com'],
    ['a backslash before the allowed host', 'https://evil.test\\.push.apple.com/x'],
    ['a backslash and an @', 'https://evil.test\\@fcm.googleapis.com/x'],
    ['a punycode lookalike', 'https://xn--fm-xbc.googleapis.com/x'],
    ['a Cyrillic lookalike', 'https://f\u0441m.googleapis.com/x'],
  ])('refuses %s', (_name, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false)
  })

  // Each names an allowed host once parsed, but is not the parsed URL's own
  // text, so another parser could read it differently.
  it.each([
    ['an upper-case host', 'https://FCM.googleapis.com/x'],
    ['an upper-case scheme', 'HTTPS://fcm.googleapis.com/x'],
    ['the default port spelled out', 'https://fcm.googleapis.com:443/x'],
    ['an empty username', 'https://@fcm.googleapis.com/x'],
    ['a percent-encoded host', 'https://%66cm.googleapis.com/x'],
    ['full-width characters', 'https://\uff46cm.googleapis.com/x'],
    ['ideographic dots', 'https://web\u3002push\u3002apple\u3002com/x'],
    ['a soft hyphen', 'https://fcm\u00ad.googleapis.com/x'],
    ['backslashes for slashes', 'https:\\\\fcm.googleapis.com\\x'],
    ['a backslash in the path', 'https://fcm.googleapis.com/x\\@evil.test'],
    ['a missing slash', 'https:/fcm.googleapis.com/x'],
    ['an extra slash', 'https:///fcm.googleapis.com/x'],
    ['a leading space', ' https://fcm.googleapis.com/x'],
    ['a trailing newline', 'https://fcm.googleapis.com/x\n'],
    ['a tab inside the host', 'https://fcm.goo\tgleapis.com/x'],
    ['a line break in the path', 'https://fcm.googleapis.com/x\r\nHost: evil.test'],
    ['dot segments', 'https://fcm.googleapis.com/a/../x'],
  ])('refuses %s', (_name, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false)
  })

  it.each([
    ['an exact host', 'https://fcm.googleapis.com./x'],
    ['a subdomain', 'https://web.push.apple.com./x'],
  ])('refuses a trailing dot on %s', (_name, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false)
  })

  it.each([
    ['a fragment', 'https://fcm.googleapis.com/x#y'],
    ['an empty fragment', 'https://fcm.googleapis.com/x#'],
  ])('refuses %s, which is never sent', (_name, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false)
  })
})

describe('pushEndpointHost', () => {
  it('names the host alone', () => {
    expect(pushEndpointHost('https://user:pass@push.example.com:8443/secret?t=1#x')).toBe(
      'push.example.com',
    )
  })

  it('answers undefined for text that is not a URL', () => {
    expect(pushEndpointHost('not-a-url/secret')).toBeUndefined()
  })
})

// The check is only worth what web-push then does with the same string. This
// drives the real library up to its https request, which never leaves.
describe('what web-push connects to', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(REAL_ENDPOINTS)('is the checked host on the default port for %s', async (endpoint) => {
    const request = vi.spyOn(https, 'request').mockImplementation((() => {
      const pending = Object.assign(new EventEmitter(), {
        end: () => pending.emit('error', new Error('not sent')),
      })
      return pending
    }) as unknown as typeof https.request)

    await expect(
      sendNotification({ endpoint, keys: { p256dh: '', auth: '' } }, null),
    ).rejects.toThrow('not sent')

    expect(request).toHaveBeenCalledTimes(1)
    const options = request.mock.calls[0]![0] as https.RequestOptions
    expect(options.hostname).toBe(pushEndpointHost(endpoint))
    expect(options.port).toBe('')
    expect(`https://${options.hostname}${options.path}`).toBe(endpoint)
  })
})
