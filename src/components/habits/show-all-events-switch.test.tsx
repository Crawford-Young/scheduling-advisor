import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ShowAllEventsSwitch } from './show-all-events-switch'

const replaceMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock }),
  usePathname: () => '/habits',
}))

describe('ShowAllEventsSwitch', () => {
  beforeEach(() => {
    replaceMock.mockClear()
  })

  it('is a switch named by its visible "All events" label, off by default', () => {
    render(<ShowAllEventsSwitch checked={false} />)
    const toggle = screen.getByRole('switch', { name: 'All events' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByText('All events')).toBeVisible()
  })

  it('reflects the server state when on', () => {
    render(<ShowAllEventsSwitch checked />)
    expect(screen.getByRole('switch', { name: 'All events' })).toBeChecked()
  })

  it('turning it on replaces the URL with ?all=1, keeping the scroll position', async () => {
    const user = userEvent.setup()
    render(<ShowAllEventsSwitch checked={false} />)
    await user.click(screen.getByRole('switch', { name: 'All events' }))
    expect(replaceMock).toHaveBeenCalledWith('/habits?all=1', { scroll: false })
  })

  it('turning it off returns to the bare path', async () => {
    const user = userEvent.setup()
    render(<ShowAllEventsSwitch checked />)
    await user.click(screen.getByRole('switch', { name: 'All events' }))
    expect(replaceMock).toHaveBeenCalledWith('/habits', { scroll: false })
  })

  it('toggles from the keyboard', async () => {
    const user = userEvent.setup()
    render(<ShowAllEventsSwitch checked={false} />)
    await user.tab()
    expect(screen.getByRole('switch', { name: 'All events' })).toHaveFocus()
    await user.keyboard(' ')
    expect(replaceMock).toHaveBeenCalledWith('/habits?all=1', { scroll: false })
  })

  it('a tap on the label text toggles it too', async () => {
    const user = userEvent.setup()
    render(<ShowAllEventsSwitch checked={false} />)
    await user.click(screen.getByText('All events'))
    expect(replaceMock).toHaveBeenCalledWith('/habits?all=1', { scroll: false })
  })

  // The library switch is 20px tall; the label around it is the 44px target.
  it('wraps label and switch in one 44px-tall target with no card around it', () => {
    render(<ShowAllEventsSwitch checked={false} />)
    const label = screen.getByText('All events').closest('label')!
    expect(label).toHaveClass('min-h-11')
    expect(label).toContainElement(screen.getByRole('switch'))
    expect(label.className).not.toMatch(/\b(border|rounded|shadow|bg-card)\b/)
  })

  it('passes axe', async () => {
    const { container } = render(
      <main>
        <ShowAllEventsSwitch checked={false} />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
