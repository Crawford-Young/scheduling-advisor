import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { ChatOptionsMenu } from './chat-options-menu'

const TRIGGER_NAME = 'Chat options'

// happy-dom + Radix dismissable-layer trap: each click is awaited on its own,
// so the menu's portal mounts before the next interaction lands.
async function openMenu(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: TRIGGER_NAME }))
}

describe('ChatOptionsMenu', () => {
  it('renders one labelled icon trigger with a 44px touch target', () => {
    render(<ChatOptionsMenu model="sonnet" onModelChange={() => {}} />)
    const trigger = screen.getByRole('button', { name: TRIGGER_NAME })
    expect(trigger).toHaveClass('size-11')
  })

  it('names the trigger in a tooltip on hover, which an open menu replaces', async () => {
    const user = userEvent.setup()
    render(<ChatOptionsMenu model="sonnet" onModelChange={() => {}} />)
    const trigger = screen.getByRole('button', { name: TRIGGER_NAME })
    await user.hover(trigger)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(TRIGGER_NAME)
    await openMenu(user)
    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('lists both model tiers as radio items with the current one checked', async () => {
    const user = userEvent.setup()
    render(<ChatOptionsMenu model="opus" onModelChange={() => {}} />)
    await openMenu(user)
    expect(await screen.findByRole('menuitemradio', { name: 'Opus ×2' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.getByRole('menuitemradio', { name: 'Sonnet ×1' })).toHaveAttribute(
      'aria-checked',
      'false',
    )
    expect(screen.getByText('Model')).toBeInTheDocument()
  })

  it('reports the chosen tier', async () => {
    const user = userEvent.setup()
    const onModelChange = vi.fn()
    render(<ChatOptionsMenu model="sonnet" onModelChange={onModelChange} />)
    await openMenu(user)
    await user.click(await screen.findByRole('menuitemradio', { name: 'Opus ×2' }))
    expect(onModelChange).toHaveBeenCalledWith('opus')
  })

  it('offers no New chat item unless the host passes one', async () => {
    const user = userEvent.setup()
    render(<ChatOptionsMenu model="sonnet" onModelChange={() => {}} />)
    await openMenu(user)
    await screen.findByRole('menuitemradio', { name: 'Sonnet ×1' })
    expect(screen.queryByRole('menuitem', { name: 'New chat' })).not.toBeInTheDocument()
  })

  it('starts a new chat from the menu when the host passes onNewChat', async () => {
    const user = userEvent.setup()
    const onNewChat = vi.fn()
    render(<ChatOptionsMenu model="sonnet" onModelChange={() => {}} onNewChat={onNewChat} />)
    await openMenu(user)
    await user.click(await screen.findByRole('menuitem', { name: 'New chat' }))
    expect(onNewChat).toHaveBeenCalledOnce()
  })

  it('has no axe violations closed or open', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <ChatOptionsMenu model="sonnet" onModelChange={() => {}} onNewChat={() => {}} />,
    )
    expect(await axe(container)).toHaveNoViolations()
    await openMenu(user)
    // The open menu itself: the body also holds Radix's focus-guard sentinels,
    // which axe flags in happy-dom (aria-hidden-focus), as other suites note.
    expect(await axe(await screen.findByRole('menu'))).toHaveNoViolations()
  })
})
