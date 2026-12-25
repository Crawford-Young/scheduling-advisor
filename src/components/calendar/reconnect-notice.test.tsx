import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { ReconnectNotice } from './reconnect-notice'

describe('ReconnectNotice', () => {
  it('says access is gone and links to where to reconnect or disconnect', async () => {
    const { container } = render(<ReconnectNotice />)
    expect(container).toHaveTextContent(
      'Cybond no longer has access to Google Calendar. Reconnect or disconnect it in Settings.',
    )
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/settings?from=calendar#integrations',
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
