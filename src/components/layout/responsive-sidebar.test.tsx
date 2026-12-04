import { act, fireEvent, render, screen } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResponsiveSidebar, resetResponsiveSidebarForTests } from './responsive-sidebar'

const KEY = 'sidebar-collapsed'
let mobile = false

function stubMatchMedia(): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(max-width: 767px)' ? mobile : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia
}

function isCollapsed(): boolean {
  return screen.getByLabelText('Main sidebar').className.includes('w-14')
}

beforeEach(() => {
  localStorage.clear()
  mobile = false
  resetResponsiveSidebarForTests()
  stubMatchMedia()
})
afterEach(() => vi.restoreAllMocks())

function ui(): React.JSX.Element {
  return <ResponsiveSidebar>{null}</ResponsiveSidebar>
}

describe('ResponsiveSidebar', () => {
  it('collapses at phone width with no stored choice', () => {
    mobile = true
    render(ui())
    expect(isCollapsed()).toBe(true)
  })

  it('stays expanded at desktop width with no stored choice', () => {
    render(ui())
    expect(isCollapsed()).toBe(false)
  })

  it('lets a stored "false" win at phone width', () => {
    mobile = true
    localStorage.setItem(KEY, 'false')
    render(ui())
    expect(isCollapsed()).toBe(false)
  })

  it('lets a stored "true" win at desktop width', () => {
    localStorage.setItem(KEY, 'true')
    render(ui())
    expect(isCollapsed()).toBe(true)
  })

  describe('collapsedFooter', () => {
    function footerUi(): React.JSX.Element {
      return (
        <ResponsiveSidebar footer={<p>wide footer</p>} collapsedFooter={<p>rail footer</p>}>
          {null}
        </ResponsiveSidebar>
      )
    }

    it('renders the collapsed footer on the collapsed rail', () => {
      mobile = true
      render(footerUi())
      expect(screen.getByText('rail footer')).toBeInTheDocument()
      expect(screen.queryByText('wide footer')).not.toBeInTheDocument()
    })

    it('renders the regular footer when expanded', () => {
      render(footerUi())
      expect(screen.getByText('wide footer')).toBeInTheDocument()
      expect(screen.queryByText('rail footer')).not.toBeInTheDocument()
    })

    it('swaps footers when the user toggles the sidebar', () => {
      render(footerUi())
      fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
      expect(screen.getByText('rail footer')).toBeInTheDocument()
    })

    it('keeps the regular footer collapsed when no collapsed footer is given', () => {
      mobile = true
      render(<ResponsiveSidebar footer={<p>wide footer</p>}>{null}</ResponsiveSidebar>)
      expect(screen.getByText('wide footer')).toBeInTheDocument()
    })
  })

  it('writes the key on toggle', () => {
    mobile = true
    render(ui())
    fireEvent.click(screen.getByRole('button'))
    expect(localStorage.getItem(KEY)).toBe('false')
    expect(isCollapsed()).toBe(false)
  })

  it('falls back to the width default when a read throws', () => {
    const getItem = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    mobile = true
    render(ui())
    expect(getItem).toHaveBeenCalledWith(KEY)
    expect(isCollapsed()).toBe(true)
  })

  it('keeps the choice in memory when a write throws', () => {
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    mobile = true
    render(ui())
    expect(isCollapsed()).toBe(true)
    fireEvent.click(screen.getByRole('button'))
    expect(setItem).toHaveBeenCalledWith(KEY, 'false')
    expect(isCollapsed()).toBe(false)
  })

  it('forwards onCollapsedChange with the next value', () => {
    const onCollapsedChange = vi.fn()
    render(<ResponsiveSidebar onCollapsedChange={onCollapsedChange}>{null}</ResponsiveSidebar>)
    fireEvent.click(screen.getByRole('button'))
    expect(onCollapsedChange).toHaveBeenCalledWith(true)
  })

  it('stays expanded when matchMedia is unavailable', () => {
    window.matchMedia = undefined as unknown as typeof window.matchMedia
    const { unmount } = render(ui())
    expect(isCollapsed()).toBe(false)
    unmount()
  })

  it('removes its media listener on unmount', () => {
    const removeEventListener = vi.fn()
    const addEventListener = vi.fn()
    window.matchMedia = vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener,
      removeEventListener,
    })) as unknown as typeof window.matchMedia
    const { unmount } = render(ui())
    expect(addEventListener).toHaveBeenCalledWith('change', expect.any(Function))
    unmount()
    expect(removeEventListener).toHaveBeenCalledWith('change', addEventListener.mock.calls[0]?.[1])
  })

  it('does not follow a breakpoint change after an explicit choice', () => {
    const listeners: Array<() => void> = []
    window.matchMedia = vi.fn().mockImplementation(() => ({
      get matches() {
        return mobile
      },
      addEventListener: (_: string, fn: () => void) => listeners.push(fn),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia
    render(ui())
    expect(isCollapsed()).toBe(false)
    mobile = true
    act(() => listeners.forEach((fn) => fn()))
    expect(isCollapsed()).toBe(true)
    fireEvent.click(screen.getByRole('button'))
    expect(isCollapsed()).toBe(false)
    mobile = false
    act(() => listeners.forEach((fn) => fn()))
    mobile = true
    act(() => listeners.forEach((fn) => fn()))
    expect(isCollapsed()).toBe(false)
  })

  it('hydrates a phone-width client over an expanded server render without mismatch', async () => {
    mobile = true
    const html = renderToString(ui())
    expect(html).toContain('w-64')
    const container = document.createElement('div')
    container.innerHTML = html
    document.body.appendChild(container)
    const onRecoverableError = vi.fn()
    let root!: ReturnType<typeof hydrateRoot>
    await act(async () => {
      root = hydrateRoot(container, ui(), { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(container.querySelector('aside')?.className).toContain('w-14')
    act(() => root.unmount())
    container.remove()
  })
})
