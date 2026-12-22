import * as React from 'react'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationList } from './conversation-list'

const pushMock = vi.fn()
const openNewConversationMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),

  useRouter: () => ({ push: pushMock }),
}))

vi.mock('next/link', () => ({
  default: ({ href, ...props }: React.ComponentProps<'a'>) => <a href={href} {...props} />,
}))

vi.mock('@/server/actions/conversations', () => ({
  openNewConversation: (...args: readonly unknown[]) => openNewConversationMock(...args),
}))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

const CONVERSATIONS = [
  { id: 'conv-2', title: 'Fitting runs into the week' },
  { id: 'conv-1', title: 'Planning my calmer week' },
  { id: 'conv-3', title: null },
] as const

function links(): HTMLElement[] {
  return within(screen.getByRole('list')).getAllByRole('link')
}

describe('ConversationList', () => {
  beforeEach(() => {
    pushMock.mockClear()
    openNewConversationMock.mockReset().mockResolvedValue({ id: 'conv-new' })
  })

  it('is a "Conversations" navigation led by "New conversation"', () => {
    render(
      <ConversationList conversations={CONVERSATIONS} activeId="conv-1" activeTitle="Planning" />,
    )
    const nav = screen.getByRole('navigation', { name: 'Conversations' })
    const button = within(nav).getByRole('button', { name: 'New conversation' })
    const list = within(nav).getByRole('list')
    // The button comes before the list in reading order.
    expect(button.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('links each conversation to its own page under its title, newest first', () => {
    render(
      <ConversationList
        conversations={CONVERSATIONS}
        activeId="conv-1"
        activeTitle="Planning my calmer week"
      />,
    )
    expect(links().map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Fitting runs into the week', '/chat/conv-2'],
      ['Planning my calmer week', '/chat/conv-1'],
      ['Untitled', '/chat/conv-3'],
    ])
  })

  it('marks the open conversation current, under the title its header shows', () => {
    render(
      <ConversationList
        conversations={CONVERSATIONS}
        activeId="conv-1"
        activeTitle="A title Cy just gave it"
      />,
    )
    const current = screen.getByRole('link', { current: 'page' })
    expect(current).toHaveAttribute('href', '/chat/conv-1')
    expect(current).toHaveTextContent('A title Cy just gave it')
    expect(links().filter((link) => link.hasAttribute('aria-current'))).toHaveLength(1)
  })

  // A new chat has no message yet, so the server list leaves it out; it still
  // shows, first, while it is open.
  it('lists an open conversation the server list leaves out, first', () => {
    render(
      <ConversationList conversations={CONVERSATIONS} activeId="conv-new" activeTitle="New chat" />,
    )
    const [first] = links()
    expect(first).toHaveTextContent('New chat')
    expect(first).toHaveAttribute('href', '/chat/conv-new')
    expect(first).toHaveAttribute('aria-current', 'page')
    expect(links()).toHaveLength(CONVERSATIONS.length + 1)
  })

  it('reports a navigation from a row and from "New conversation"', async () => {
    const onNavigate = vi.fn()
    render(
      <ConversationList
        conversations={CONVERSATIONS}
        activeId="conv-1"
        activeTitle="Planning my calmer week"
        onNavigate={onNavigate}
      />,
    )
    fireEvent.click(screen.getByRole('link', { name: 'Fitting runs into the week' }))
    expect(onNavigate).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    // "New conversation" is the Reflections button: it finds or makes the unused chat.
    await vi.waitFor(() => expect(pushMock).toHaveBeenCalledWith('/chat/conv-new'))
    // Reported once the chat opens, not on the press (#266).
    expect(onNavigate).toHaveBeenCalledTimes(2)
    expect(pushMock.mock.invocationCallOrder[0]).toBeLessThan(
      onNavigate.mock.invocationCallOrder[1]!,
    )
  })

  // #266: a failed open must not close the sheet, or its alert shows in a closed one.
  it('reports no navigation when "New conversation" fails, and keeps its alert in view', async () => {
    openNewConversationMock.mockRejectedValueOnce(new Error('down'))
    const onNavigate = vi.fn()
    const { container } = render(
      <ConversationList
        conversations={CONVERSATIONS}
        activeId="conv-1"
        activeTitle="Planning my calmer week"
        onNavigate={onNavigate}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't open a new chat.")
    expect(onNavigate).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <ConversationList
        conversations={CONVERSATIONS}
        activeId="conv-1"
        activeTitle="Planning my calmer week"
      />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
