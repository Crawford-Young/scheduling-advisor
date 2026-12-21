import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useIsScrollable } from './use-is-scrollable'

// happy-dom lays nothing out, so the measured sizes are set by hand.
const sizes = { scrollHeight: 100, clientHeight: 100 }

class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  readonly targets: Element[] = []
  disconnected = false
  constructor(private readonly callback: ResizeObserverCallback) {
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

function Probe({ extra = false }: { readonly extra?: boolean }): React.JSX.Element {
  const [ref, scrollable] = useIsScrollable()
  return (
    <div ref={ref} data-testid="region" data-scrollable={String(scrollable)}>
      <p>content</p>
      {extra && <p>more</p>}
    </div>
  )
}

function scrollable(): string | undefined {
  return screen.getByTestId('region').dataset.scrollable
}

describe('useIsScrollable', () => {
  beforeEach(() => {
    MockResizeObserver.instances = []
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(
      () => sizes.scrollHeight,
    )
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(
      () => sizes.clientHeight,
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    sizes.scrollHeight = 100
    sizes.clientHeight = 100
  })

  it('is false when the content fits', () => {
    render(<Probe />)
    expect(scrollable()).toBe('false')
  })

  it('is true when the content is taller than the box', () => {
    sizes.scrollHeight = 250
    render(<Probe />)
    expect(scrollable()).toBe('true')
  })

  it('re-measures when the box or its content resizes', () => {
    render(<Probe />)
    sizes.scrollHeight = 250
    act(() => MockResizeObserver.instances.forEach((observer) => observer.trigger()))
    expect(scrollable()).toBe('true')
    sizes.scrollHeight = 100
    act(() => MockResizeObserver.instances.forEach((observer) => observer.trigger()))
    expect(scrollable()).toBe('false')
  })

  it('watches the element and each child, and stops on unmount', () => {
    const { unmount } = render(<Probe />)
    const targets = MockResizeObserver.instances.flatMap((observer) => observer.targets)
    expect(targets).toContain(screen.getByTestId('region'))
    expect(targets).toContain(screen.getByText('content'))
    unmount()
    expect(MockResizeObserver.instances.every((observer) => observer.disconnected)).toBe(true)
  })

  it('measures once where ResizeObserver is missing', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    sizes.scrollHeight = 250
    render(<Probe />)
    expect(scrollable()).toBe('true')
  })
})
