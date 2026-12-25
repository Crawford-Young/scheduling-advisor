import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ChatHeader } from './chat-header'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('./model-tier-select', () => ({
  ModelTierSelect: ({ value, onChange }: { value: string; onChange: (tier: string) => void }) => (
    <button data-testid="model-tier-select" data-value={value} onClick={() => onChange('opus')}>
      model:{value}
    </button>
  ),
}))

vi.mock('./chat-options-menu', () => ({
  ChatOptionsMenu: ({
    model,
    onModelChange,
    onNewChat,
  }: {
    model: string
    onModelChange: (tier: string) => void
    onNewChat?: () => void
  }) => (
    <button
      data-testid="chat-options-menu"
      data-model={model}
      data-new-chat={String(Boolean(onNewChat))}
      onClick={() => onModelChange('opus')}
    >
      options:{model}
    </button>
  ),
}))

const baseProps = {
  onBack: () => {},
  model: 'sonnet' as const,
  onModelChange: () => {},
}

describe('ChatHeader', () => {
  it('shows a small decorative Cy right beside the title (cybond-specs#12)', () => {
    render(<ChatHeader title="My chat" {...baseProps} />)
    const heading = screen.getByRole('heading', { level: 1, name: 'My chat' })
    const avatar = heading.previousElementSibling as HTMLElement
    expect(avatar).toHaveAttribute('aria-hidden', 'true')
    expect(avatar.className.split(/\s+/)).toContain('size-6')
    expect(decodeURIComponent(avatar.querySelector('img')?.getAttribute('src') ?? '')).toContain(
      '/cy-avatar.png',
    )
  })

  it('renders conversation title', () => {
    render(<ChatHeader title="My chat" {...baseProps} />)
    expect(screen.getByText('My chat')).toBeInTheDocument()
  })

  it('renders Untitled when title is null', () => {
    render(<ChatHeader title={null} {...baseProps} />)
    expect(screen.getByText('Untitled')).toBeInTheDocument()
  })

  // The header only renders on /chat/<id>, where the conversation title is
  // the page heading (axe page-has-heading-one, #104).
  it('renders the title as the page h1', () => {
    render(<ChatHeader title="My chat" {...baseProps} />)
    expect(screen.getByRole('heading', { level: 1, name: 'My chat' })).toBeInTheDocument()
  })

  it('renders Untitled as the page h1 when title is null', () => {
    render(<ChatHeader title={null} {...baseProps} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Untitled' })).toBeInTheDocument()
  })

  it('shows a visible Reflections label on the way back to past conversations', () => {
    render(<ChatHeader title="Chat" {...baseProps} />)
    expect(screen.getByRole('button', { name: 'Back to reflections' })).toHaveTextContent(
      'Reflections',
    )
  })

  it('calls onBack when back button clicked', async () => {
    const user = userEvent.setup()
    const onBack = vi.fn()
    render(<ChatHeader title="Chat" {...baseProps} onBack={onBack} />)
    await user.click(screen.getByRole('button', { name: 'Back to reflections' }))
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('does not render a token chip', () => {
    render(<ChatHeader title="Chat" {...baseProps} />)
    expect(screen.queryByLabelText(/token balance/i)).not.toBeInTheDocument()
  })

  it('shows the full title in a tooltip on hover', async () => {
    const user = userEvent.setup()
    const longTitle =
      'An extremely long conversation title that would otherwise overflow the header bar entirely'
    render(<ChatHeader title={longTitle} {...baseProps} />)
    await user.hover(screen.getByText(longTitle))
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent(longTitle)
  })

  it('truncates the title from md up with a flexible width instead of a fixed max-width', () => {
    render(<ChatHeader title="Chat" {...baseProps} />)
    const titleEl = screen.getByText('Chat')
    expect(titleEl).toHaveClass('md:truncate')
    expect(titleEl.className).not.toContain('max-w-xs')
  })

  // Beside the labelled back button, the avatar and the options menu, a 375px
  // row leaves the title about 140px: it wraps between words, at most two lines.
  it('wraps the title to at most two lines below md instead of cutting it off', () => {
    render(<ChatHeader title="Chat" {...baseProps} />)
    const titleEl = screen.getByText('Chat')
    expect(titleEl).toHaveClass('max-md:line-clamp-2', 'max-md:break-words', 'max-md:leading-tight')
    expect(titleEl.className.split(/\s+/)).not.toContain('truncate')
  })

  it('renders the model selector seeded with the current model', () => {
    render(<ChatHeader title="Chat" {...baseProps} model="opus" />)
    expect(screen.getByTestId('model-tier-select')).toHaveAttribute('data-value', 'opus')
  })

  it('calls onModelChange when the model selector changes', async () => {
    const user = userEvent.setup()
    const onModelChange = vi.fn()
    render(<ChatHeader title="Chat" {...baseProps} onModelChange={onModelChange} />)
    await user.click(screen.getByTestId('model-tier-select'))
    expect(onModelChange).toHaveBeenCalledWith('opus')
  })

  // #801: below xl the conversation list is a sheet, opened from the header.
  describe('conversations', () => {
    it('opens the conversation list from a button shown below xl only', async () => {
      const user = userEvent.setup()
      const onOpenConversations = vi.fn()
      render(<ChatHeader title="Chat" {...baseProps} onOpenConversations={onOpenConversations} />)
      const button = screen.getByRole('button', { name: 'Conversations' })
      expect(button).toHaveClass('xl:hidden', 'max-md:size-11')
      await user.click(button)
      expect(onOpenConversations).toHaveBeenCalledOnce()
    })

    it('names the icon-only list button in a tooltip on hover', async () => {
      const user = userEvent.setup()
      render(<ChatHeader title="Chat" {...baseProps} onOpenConversations={() => {}} />)
      const button = screen.getByRole('button', { name: 'Conversations' })
      await user.hover(button)
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Conversations')
      expect(button).not.toHaveAttribute('title')
    })

    it('shows no list button without a list to open', () => {
      render(<ChatHeader title="Chat" {...baseProps} />)
      expect(screen.queryByRole('button', { name: 'Conversations' })).not.toBeInTheDocument()
    })

    // The list button takes 44px of a phone's row; the avatar gives it back,
    // as in the popup header, so the title keeps its room.
    it('hides the avatar below sm', () => {
      render(<ChatHeader title="My chat" {...baseProps} />)
      const heading = screen.getByRole('heading', { level: 1, name: 'My chat' })
      expect(heading.previousElementSibling).toHaveClass('max-sm:hidden')
    })
  })

  // Phones: the picker moves into the overflow menu so the h1 keeps the row.
  describe('phone width', () => {
    it('shows the model select from md up only', () => {
      render(<ChatHeader title="Chat" {...baseProps} />)
      expect(screen.getByTestId('model-tier-select').parentElement).toHaveClass('max-md:hidden')
    })

    it('shows the overflow menu below md only, seeded with the current model', () => {
      render(<ChatHeader title="Chat" {...baseProps} model="opus" />)
      const menu = screen.getByTestId('chat-options-menu')
      expect(menu.parentElement).toHaveClass('md:hidden')
      expect(menu).toHaveAttribute('data-model', 'opus')
      // The full page has no New chat action.
      expect(menu).toHaveAttribute('data-new-chat', 'false')
    })

    it('changes the model from the overflow menu', async () => {
      const user = userEvent.setup()
      const onModelChange = vi.fn()
      render(<ChatHeader title="Chat" {...baseProps} onModelChange={onModelChange} />)
      await user.click(screen.getByTestId('chat-options-menu'))
      expect(onModelChange).toHaveBeenCalledWith('opus')
    })

    // Its visible Reflections label already makes it wider than 44px.
    it('gives the back button a 44px touch target below md', () => {
      render(<ChatHeader title="Chat" {...baseProps} />)
      expect(screen.getByRole('button', { name: 'Back to reflections' })).toHaveClass('max-md:h-11')
    })
  })
})
