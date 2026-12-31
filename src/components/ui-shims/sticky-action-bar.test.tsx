import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STICKY_ACTION_BAR_HEIGHT_VAR, StickyActionBar } from './sticky-action-bar'

// happy-dom has no layout, so the observer is a mock the tests fire by hand.
class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  readonly targets: Element[] = []
  disconnected = false
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.targets.push(target)
  }

  unobserve(): void {}

  disconnect(): void {
    this.disconnected = true
  }

  trigger(): void {
    this.callback([], this as unknown as ResizeObserver)
  }
}

const originalResizeObserver = globalThis.ResizeObserver

function heightVar(): string {
  return document.documentElement.style.getPropertyValue(STICKY_ACTION_BAR_HEIGHT_VAR)
}

function mockHeight(element: HTMLElement, height: number): void {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ height } as DOMRect)
}

describe('StickyActionBar', () => {
  beforeEach(() => {
    MockResizeObserver.instances = []
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
  })

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver
    document.documentElement.style.removeProperty(STICKY_ACTION_BAR_HEIGHT_VAR)
  })

  it('renders its children in a named group pinned to the bottom', () => {
    render(
      <StickyActionBar label="Session actions">
        <button type="button">Go</button>
      </StickyActionBar>,
    )
    const bar = screen.getByRole('group', { name: 'Session actions' })
    expect(bar).toContainElement(screen.getByRole('button', { name: 'Go' }))
    expect(bar).toHaveClass('sticky', 'bottom-0')
  })

  it('cancels the shell padding under it too, so it rests on main’s bottom at the scroll end', () => {
    render(
      <StickyActionBar label="Session actions">
        <button type="button">Go</button>
      </StickyActionBar>,
    )
    // The (app) wrapper pads `p-4 sm:p-6 md:pb-24`; without these the bar
    // would float that far above the bottom once the page is scrolled out.
    expect(screen.getByRole('group', { name: 'Session actions' })).toHaveClass(
      '-mb-4',
      'sm:-mb-6',
      'md:-mb-24',
    )
  })

  it('leaves its top margin to the page, alongside its own offsets', () => {
    render(
      <StickyActionBar label="Unsaved changes" className="mt-6 md:mt-24">
        <button type="button">Save</button>
      </StickyActionBar>,
    )
    const group = screen.getByRole('group', { name: 'Unsaved changes' })
    // A fab clearance above the bar is the page's call (Settings takes it;
    // the session page's sticky details column would clip at short heights).
    expect(group).toHaveClass('mt-6', 'md:mt-24', 'md:-mb-24')
  })

  it('adds no top margin of its own', () => {
    render(
      <StickyActionBar label="Session actions">
        <button type="button">Go</button>
      </StickyActionBar>,
    )
    expect(screen.getByRole('group', { name: 'Session actions' }).className).not.toMatch(
      /(^|\s)(\w+:)*mt-/,
    )
  })

  it('publishes its height for floating controls, follows resizes, and clears it on unmount', () => {
    const { unmount } = render(
      <StickyActionBar label="Session actions">
        <span>Body</span>
      </StickyActionBar>,
    )
    const bar = screen.getByRole('group', { name: 'Session actions' })
    const observer = MockResizeObserver.instances[0]!
    expect(observer.targets).toEqual([bar])
    // happy-dom measures 0 before any resize.
    expect(heightVar()).toBe('0px')

    mockHeight(bar, 68)
    observer.trigger()
    expect(heightVar()).toBe('68px')

    unmount()
    expect(observer.disconnected).toBe(true)
    expect(heightVar()).toBe('')
  })

  it('still publishes its height once where ResizeObserver is missing', () => {
    // @ts-expect-error -- simulating a browser without ResizeObserver
    delete globalThis.ResizeObserver
    const { unmount } = render(
      <StickyActionBar label="Session actions">
        <span>Body</span>
      </StickyActionBar>,
    )
    expect(heightVar()).toBe('0px')
    unmount()
    expect(heightVar()).toBe('')
  })

  it('publishes no height while a short window has it unstuck, and again once it sticks', () => {
    const { unmount } = render(
      <StickyActionBar label="Session actions">
        <span>Body</span>
      </StickyActionBar>,
    )
    const bar = screen.getByRole('group', { name: 'Session actions' })
    // Faked after the query, which reads real styles.
    let position = 'static'
    const computed = vi
      .spyOn(window, 'getComputedStyle')
      .mockImplementation(() => ({ position }) as CSSStyleDeclaration)
    mockHeight(bar, 68)
    MockResizeObserver.instances[0]!.trigger()
    expect(heightVar()).toBe('')

    // A taller window does not resize the bar, so the window itself is watched.
    position = 'sticky'
    window.dispatchEvent(new Event('resize'))
    expect(heightVar()).toBe('68px')

    position = 'static'
    window.dispatchEvent(new Event('resize'))
    expect(heightVar()).toBe('')

    unmount()
    position = 'sticky'
    window.dispatchEvent(new Event('resize'))
    expect(heightVar()).toBe('')
    computed.mockRestore()
  })
})
