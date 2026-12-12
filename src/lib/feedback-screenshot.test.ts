import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reportMessage } from '@/lib/report-error'
import { captureReportScreenshot, screenshotFailureName } from './feedback-screenshot'

const ATTR = 'data-feedback-widget'
const capture = vi.hoisted(() => vi.fn<() => Promise<string>>())

vi.mock('@/lib/ui', () => ({
  FEEDBACK_WIDGET_ATTR: 'data-feedback-widget',
  captureFeedbackScreenshot: capture,
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

function addImage(src: string, attrs: Readonly<Record<string, string>> = {}): HTMLImageElement {
  const img = document.createElement('img')
  img.src = src
  for (const [name, value] of Object.entries(attrs)) img.setAttribute(name, value)
  document.body.append(img)
  return img
}

/** Each image's exclusion attribute as the capture saw it (set by the mock below). */
const excludedAtCapture = new Map<HTMLImageElement, boolean>()

function excludedDuringCapture(images: readonly HTMLImageElement[]): boolean[] {
  expect(capture).toHaveBeenCalledOnce()
  return images.map((img) => excludedAtCapture.get(img) ?? false)
}

beforeEach(() => {
  excludedAtCapture.clear()
  capture.mockReset()
  vi.mocked(reportMessage).mockReset()
  capture.mockImplementation(() => {
    for (const img of document.querySelectorAll('img')) {
      excludedAtCapture.set(img, img.hasAttribute(ATTR))
    }
    return Promise.resolve('data:image/png;base64,AAAA')
  })
})

afterEach(() => {
  document.body.replaceChildren()
})

describe('captureReportScreenshot', () => {
  it('captures the viewport with the library and resolves with its PNG', async () => {
    await expect(captureReportScreenshot()).resolves.toBe('data:image/png;base64,AAAA')
    expect(capture).toHaveBeenCalledExactlyOnceWith()
  })

  it('leaves cross-origin images out of the capture, since the CSP blocks fetching them', async () => {
    const avatar = addImage('https://lh3.googleusercontent.com/a/someone=s96-c')
    const ad = addImage('https://tpc.googlesyndication.com/simgad/1')
    const local = addImage('/_next/image?url=%2Fcy-avatar.png&w=64&q=75')
    const inline = addImage('data:image/png;base64,AAAA')
    const blob = addImage(`blob:${window.location.origin}/00000000-0000-4000-8000-000000000000`)

    await captureReportScreenshot()

    expect(excludedDuringCapture([avatar, ad, local, inline, blob])).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])
  })

  it('leaves an image with an unparsable src out instead of failing before the capture', async () => {
    const broken = addImage('http://[')

    await expect(captureReportScreenshot()).resolves.toBe('data:image/png;base64,AAAA')

    expect(excludedDuringCapture([broken])).toEqual([true])
    expect(broken.hasAttribute(ATTR)).toBe(false)
  })

  it('restores the page after the capture, keeping an exclusion that was already there', async () => {
    const avatar = addImage('https://lh3.googleusercontent.com/a/someone=s96-c')
    const ownWidget = addImage('https://example.test/widget.png', { [ATTR]: '' })

    await captureReportScreenshot()

    expect(avatar.hasAttribute(ATTR)).toBe(false)
    expect(ownWidget.getAttribute(ATTR)).toBe('')
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('logs only the failure name and rethrows, restoring the page', async () => {
    const avatar = addImage('https://lh3.googleusercontent.com/a/someone=s96-c')
    const failure = new TypeError('Failed to fetch https://lh3.googleusercontent.com/a/someone')
    capture.mockRejectedValueOnce(failure)

    await expect(captureReportScreenshot()).rejects.toBe(failure)

    expect(reportMessage).toHaveBeenCalledExactlyOnceWith('Feedback screenshot failed: TypeError')
    expect(avatar.hasAttribute(ATTR)).toBe(false)
  })
})

describe('screenshotFailureName', () => {
  it('names an Error or DOMException by its name, never its message', () => {
    expect(screenshotFailureName(new Error('at https://example.test/x'))).toBe('Error')
    expect(screenshotFailureName(new DOMException('tainted', 'SecurityError'))).toBe(
      'SecurityError',
    )
  })

  it('names a rejected load event by its type, as html-to-image rejects a failed image', () => {
    expect(screenshotFailureName(new Event('error'))).toBe('Event(error)')
  })

  it('names anything else by its type', () => {
    expect(screenshotFailureName('https://example.test/leak')).toBe('string')
    expect(screenshotFailureName(undefined)).toBe('undefined')
    expect(screenshotFailureName(null)).toBe('null')
  })
})
