import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FEEDBACK_WIDGET_ATTR, captureFeedbackScreenshot } from '@/lib/ui'
import { captureViewportScreenshot } from './feedback-screenshot'

vi.mock('@/lib/ui', () => ({
  FEEDBACK_WIDGET_ATTR: 'data-feedback-widget',
  captureFeedbackScreenshot: vi.fn(),
}))

const VIEWPORT = { width: 1000, height: 800 } as const

function chip(position: string, rect: Partial<DOMRect>, attrs: Record<string, string> = {}) {
  const element = document.createElement('div')
  element.style.position = position
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value)
  element.getBoundingClientRect = () =>
    ({ top: 0, left: 0, bottom: 10, right: 10, ...rect }) as DOMRect
  document.body.appendChild(element)
  return element
}

describe('captureViewportScreenshot', () => {
  beforeEach(() => {
    vi.stubGlobal('innerWidth', VIEWPORT.width)
    vi.stubGlobal('innerHeight', VIEWPORT.height)
    vi.mocked(captureFeedbackScreenshot).mockResolvedValue('data:image/png;base64,AAAA')
  })
  afterEach(() => {
    document.body.replaceChildren()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('leaves out absolutely positioned elements fully outside the window while it captures', async () => {
    const below = chip('absolute', { top: 900, bottom: 940 })
    const above = chip('absolute', { top: -50, bottom: 0 })
    const left = chip('absolute', { left: -30, right: 0 })
    const right = chip('absolute', { left: 1000, right: 1040 })
    const seen: boolean[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(...[below, above, left, right].map((e) => e.hasAttribute(FEEDBACK_WIDGET_ATTR)))
      return 'data:image/png;base64,AAAA'
    })

    await expect(captureViewportScreenshot()).resolves.toBe('data:image/png;base64,AAAA')
    expect(seen).toEqual([true, true, true, true])
  })

  it('keeps what is in view, what is in the flow, and what already carries the attribute', async () => {
    const inView = chip('absolute', { top: 100, bottom: 140 })
    const straddling = chip('absolute', { top: 780, bottom: 820 })
    const inFlowBelow = chip('static', { top: 900, bottom: 940 })
    const own = chip('absolute', { top: 900, bottom: 940 }, { [FEEDBACK_WIDGET_ATTR]: 'own' })
    const seen: (string | null)[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(
        ...[inView, straddling, inFlowBelow, own].map((e) => e.getAttribute(FEEDBACK_WIDGET_ATTR)),
      )
      return 'data:image/png;base64,AAAA'
    })

    await captureViewportScreenshot()
    expect(seen).toEqual([null, null, null, 'own'])
  })

  // #939: an empty box can still show what overflows it.
  it('keeps empty boxes and off-screen fixed or sticky elements', async () => {
    const noHeight = chip('absolute', { top: 0, bottom: 0 })
    const noWidth = chip('absolute', { left: 0, right: 0 })
    const fixed = chip('fixed', { top: 900, bottom: 940 })
    const sticky = chip('sticky', { top: 900, bottom: 940 })
    const seen: boolean[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(
        ...[noHeight, noWidth, fixed, sticky].map((e) => e.hasAttribute(FEEDBACK_WIDGET_ATTR)),
      )
      return 'data:image/png;base64,AAAA'
    })

    await captureViewportScreenshot()
    expect(seen).toEqual([false, false, false, false])
  })

  it('removes only the marks it added, after a capture and after a failed one', async () => {
    const below = chip('absolute', { top: 900, bottom: 940 })
    const own = chip('absolute', { top: 900, bottom: 940 }, { [FEEDBACK_WIDGET_ATTR]: '' })
    await captureViewportScreenshot()
    expect(below.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(false)
    expect(own.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(true)

    vi.mocked(captureFeedbackScreenshot).mockRejectedValue(new Error('boom'))
    await expect(captureViewportScreenshot()).rejects.toThrow('boom')
    expect(below.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(false)
    expect(own.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(true)
  })
})
