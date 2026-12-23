import { describe, expect, it } from 'vitest'
import { deviceLabel } from '@/lib/device-label'

const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0'

describe('deviceLabel', () => {
  it.each([
    [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36`, 'Chrome on Windows'],
    [`Mozilla/5.0 (Windows NT 10.0) ${CHROME} Safari/537.36 Edg/141.0.0.0`, 'Edge on Windows'],
    [`Mozilla/5.0 (X11; Linux x86_64) ${CHROME} Safari/537.36 OPR/120.0`, 'Opera on Linux'],
    [`Mozilla/5.0 (X11; CrOS x86_64) ${CHROME} Safari/537.36`, 'Chrome on ChromeOS'],
    [
      `Mozilla/5.0 (Linux; Android 15; SM-S921B) SamsungBrowser/28.0 ${CHROME} Mobile`,
      'Samsung Internet on Android',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      'Safari on iPhone',
    ],
    [
      'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/141.0 Mobile/15E148 Safari/604.1',
      'Chrome on iPad',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.0; rv:143.0) Gecko/20100101 Firefox/143.0',
      'Firefox on Mac',
    ],
  ])('names the browser and the system: %s', (userAgent, label) => {
    expect(deviceLabel(userAgent)).toBe(label)
  })

  it('says what it can when only one is known', () => {
    expect(deviceLabel('Firefox/143.0')).toBe('Firefox')
    expect(deviceLabel('SomeBrowser (Windows NT 10.0)')).toBe('Windows')
  })

  it('says nothing of a browser it does not know, and never repeats it', () => {
    expect(deviceLabel('curl/8.0')).toBeNull()
    expect(deviceLabel('')).toBeNull()
    expect(deviceLabel(null)).toBeNull()
  })
})
