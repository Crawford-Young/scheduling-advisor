import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstallMode } from '@/lib/install-prompt'

const store = vi.hoisted(() => ({
  mode: 'hidden' as InstallMode,
  subscribers: new Set<() => void>(),
  promptInstall: vi.fn(),
}))
vi.mock('@/lib/install-prompt', () => ({
  subscribeInstallMode: (onChange: () => void) => {
    store.subscribers.add(onChange)
    return () => store.subscribers.delete(onChange)
  },
  getInstallMode: () => store.mode,
  getServerInstallMode: () => 'hidden',
  promptInstall: store.promptInstall,
}))
const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError }))

import { InstallAppRow } from './install-app-row'

function setMode(mode: InstallMode): void {
  store.mode = mode
  for (const onChange of store.subscribers) onChange()
}

describe('InstallAppRow', () => {
  beforeEach(() => {
    store.mode = 'hidden'
    store.subscribers.clear()
    store.promptInstall.mockReset().mockResolvedValue(undefined)
    reportError.mockReset()
  })

  it('renders nothing when there is nothing to offer', () => {
    const { container } = render(<InstallAppRow />)
    expect(container).toBeEmptyDOMElement()
  })

  it('offers an Install button that opens the browser install dialog', async () => {
    store.mode = 'prompt'
    render(<InstallAppRow />)
    expect(screen.getByText('Install Cybond')).toBeInTheDocument()
    expect(screen.getByText(/home screen/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(store.promptInstall).toHaveBeenCalledTimes(1)
  })

  it('is a settings Row whose Install button is a 44px touch target', () => {
    store.mode = 'prompt'
    render(<InstallAppRow />)
    const button = screen.getByRole('button', { name: 'Install' })
    expect(button).toHaveClass('h-11')
    expect(button).not.toHaveClass('h-10')
    const row = button.parentElement as HTMLElement
    expect(row).toHaveClass('min-h-12')
    expect(row).toHaveTextContent('Install Cybond')
  })

  it('tells an iPhone to use the Share sheet, with no button to press', () => {
    store.mode = 'ios'
    render(<InstallAppRow />)
    expect(screen.getByText('Install Cybond')).toBeInTheDocument()
    expect(screen.getByText('Tap Share, then Add to Home Screen.')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('appears when the browser offers its prompt after the page has rendered', () => {
    render(<InstallAppRow />)
    act(() => setMode('prompt'))
    expect(screen.getByRole('button', { name: 'Install' })).toBeInTheDocument()
  })

  it('disappears once the app is installed', () => {
    store.mode = 'prompt'
    render(<InstallAppRow />)
    act(() => setMode('hidden'))
    expect(screen.queryByText('Install Cybond')).not.toBeInTheDocument()
  })

  it('reports a failed install dialog instead of throwing', async () => {
    const failure = new Error('prompt failed')
    store.promptInstall.mockRejectedValue(failure)
    store.mode = 'prompt'
    render(<InstallAppRow />)
    await userEvent.click(screen.getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(reportError).toHaveBeenCalledWith(failure))
  })

  it.each<InstallMode>(['prompt', 'ios'])('has no axe violations (%s)', async (mode) => {
    store.mode = mode
    const { container } = render(<InstallAppRow />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
