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

  it('leaves out elements that are not displayed, in view or in the flow', async () => {
    const hiddenInView = chip('absolute', { top: 100, bottom: 140 })
    hiddenInView.style.display = 'none'
    const hiddenInFlow = chip('static', { top: 100, bottom: 140 })
    hiddenInFlow.style.display = 'none'
    const shown = chip('static', { top: 100, bottom: 140 })
    const seen: boolean[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(
        ...[hiddenInView, hiddenInFlow, shown].map((e) => e.hasAttribute(FEEDBACK_WIDGET_ATTR)),
      )
      return 'data:image/png;base64,AAAA'
    })

    await captureViewportScreenshot()
    expect(seen).toEqual([true, true, false])
  })

  it('keeps a hidden SVG sprite, which a <use> elsewhere may draw from', async () => {
    const sprite = chip('static', {})
    sprite.style.display = 'none'
    sprite.innerHTML = '<svg><symbol id="icon"></symbol></svg>'
    const defs = chip('static', {})
    defs.style.display = 'none'
    defs.innerHTML = '<svg><defs><linearGradient id="fade"></linearGradient></defs></svg>'
    const gradient = defs.querySelector('linearGradient')
    if (gradient === null) throw new Error('no gradient')
    gradient.setAttribute('style', 'display: none')
    const seen: boolean[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(...[sprite, defs, gradient].map((e) => e.hasAttribute(FEEDBACK_WIDGET_ATTR)))
      return 'data:image/png;base64,AAAA'
    })

    await captureViewportScreenshot()
    expect(seen).toEqual([false, false, false])
  })

  it('keeps a hidden sprite with no symbol or defs, and drops a hidden icon with no ids', async () => {
    const sprite = chip('static', {})
    sprite.style.display = 'none'
    sprite.innerHTML = '<svg><g id="glyph"></g></svg>'
    const svgRoot = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svgRoot.setAttribute('style', 'display: none')
    document.body.appendChild(svgRoot)
    const cluster = chip('static', {})
    cluster.style.display = 'none'
    cluster.innerHTML = '<svg><path d="M0 0"></path></svg>'
    const seen: boolean[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(...[sprite, svgRoot, cluster].map((e) => e.hasAttribute(FEEDBACK_WIDGET_ATTR)))
      return 'data:image/png;base64,AAAA'
    })

    await captureViewportScreenshot()
    expect(seen).toEqual([false, false, true])
  })

  it('keeps an offscreen svg, dialog or sprite holder, and a hidden wrapper of an svg with an id', async () => {
    const offscreen = { top: -40, bottom: -10, left: 0, right: 30 }
    const svgRoot = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svgRoot.setAttribute('style', 'position: absolute')
    svgRoot.getBoundingClientRect = () => offscreen as DOMRect
    document.body.appendChild(svgRoot)
    const dialog = chip('absolute', offscreen, { role: 'dialog' })
    const holder = chip('absolute', offscreen)
    holder.innerHTML = '<svg><linearGradient id="fade"></linearGradient></svg>'
    const wrapper = chip('static', {})
    wrapper.style.display = 'none'
    wrapper.innerHTML = '<svg id="glyphs"></svg>'
    const seen: boolean[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(
        ...[svgRoot, dialog, holder, wrapper].map((e) => e.hasAttribute(FEEDBACK_WIDGET_ATTR)),
      )
      return 'data:image/png;base64,AAAA'
    })

    await captureViewportScreenshot()
    expect(seen).toEqual([false, false, false, false])
  })

  it('never marks a style element or a hidden dialog', async () => {
    const style = document.createElement('style')
    style.textContent = '::-webkit-scrollbar { display: none }'
    style.setAttribute('style', 'display: none')
    document.body.appendChild(style)
    const dialog = chip('static', {}, { role: 'dialog' })
    dialog.style.display = 'none'
    const seen: boolean[] = []
    vi.mocked(captureFeedbackScreenshot).mockImplementation(async () => {
      seen.push(...[style, dialog].map((e) => e.hasAttribute(FEEDBACK_WIDGET_ATTR)))
      return 'data:image/png;base64,AAAA'
    })

    await captureViewportScreenshot()
    expect(seen).toEqual([false, false])
  })

  it('removes only the marks it added, after a capture and after a failed one', async () => {
    const below = chip('absolute', { top: 900, bottom: 940 })
    const hidden = chip('static', {})
    hidden.style.display = 'none'
    const own = chip('absolute', { top: 900, bottom: 940 }, { [FEEDBACK_WIDGET_ATTR]: '' })
    await captureViewportScreenshot()
    expect(below.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(false)
    expect(hidden.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(false)
    expect(own.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(true)

    vi.mocked(captureFeedbackScreenshot).mockRejectedValue(new Error('boom'))
    await expect(captureViewportScreenshot()).rejects.toThrow('boom')
    expect(below.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(false)
    expect(own.hasAttribute(FEEDBACK_WIDGET_ATTR)).toBe(true)
  })
})
