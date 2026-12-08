import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { NewConversationButton } from './new-conversation-button'

describe('NewConversationButton', () => {
  // #251: a link to the new chat page, which creates the row on the first
  // message; a tap alone writes nothing.
  it('is a link labeled "New conversation" to the new chat page', () => {
    render(<NewConversationButton />)
    expect(screen.getByRole('link', { name: 'New conversation' })).toHaveAttribute(
      'href',
      '/chat/new',
    )
  })

  it('is not a button that could call a server action on tap', () => {
    render(<NewConversationButton />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
