import { act, fireEvent, render, screen } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResponsiveSidebar, resetResponsiveSidebarForTests } from './responsive-sidebar'

const KEY = 'sidebar-collapsed'
function isCollapsed(): boolean {
  return screen.getByLabelText('Main sidebar').className.includes('w-14')
}

beforeEach(() => {
  localStorage.clear()
  resetResponsiveSidebarForTests()
})
afterEach(() => vi.restoreAllMocks())

function ui(): React.JSX.Element {
  return <ResponsiveSidebar>{null}</ResponsiveSidebar>
}

describe('ResponsiveSidebar', () => {
  it('stays expanded with no stored choice', () => {
    render(ui())
    expect(isCollapsed()).toBe(false)
  })

  it('lets a stored "true" win', () => {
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
      localStorage.setItem(KEY, 'true')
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
      localStorage.setItem(KEY, 'true')
      render(<ResponsiveSidebar footer={<p>wide footer</p>}>{null}</ResponsiveSidebar>)
      expect(screen.getByText('wide footer')).toBeInTheDocument()
    })
  })

  it('writes the key on toggle', () => {
    render(ui())
    fireEvent.click(screen.getByRole('button'))
    expect(localStorage.getItem(KEY)).toBe('true')
    expect(isCollapsed()).toBe(true)
  })

  it('falls back to expanded when a read throws', () => {
    const getItem = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    render(ui())
    expect(getItem).toHaveBeenCalledWith(KEY)
    expect(isCollapsed()).toBe(false)
    getItem.mockRestore()
  })

  it('keeps the choice in memory when a write throws', () => {
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    render(ui())
    expect(isCollapsed()).toBe(false)
    fireEvent.click(screen.getByRole('button'))
    expect(setItem).toHaveBeenCalledWith(KEY, 'true')
    expect(isCollapsed()).toBe(true)
    setItem.mockRestore()
  })

  it('forwards onCollapsedChange with the next value', () => {
    const onCollapsedChange = vi.fn()
    render(<ResponsiveSidebar onCollapsedChange={onCollapsedChange}>{null}</ResponsiveSidebar>)
    fireEvent.click(screen.getByRole('button'))
    expect(onCollapsedChange).toHaveBeenCalledWith(true)
  })

  it('hydrates a client with a stored collapse over an expanded server render without mismatch', async () => {
    const html = renderToString(ui())
    expect(html).toContain('w-64')
    localStorage.setItem(KEY, 'true')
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
