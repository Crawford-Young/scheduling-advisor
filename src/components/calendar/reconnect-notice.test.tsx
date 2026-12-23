import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { ReconnectNotice } from './reconnect-notice'

describe('ReconnectNotice', () => {
  it('says the calendar stopped working and links to where to reconnect it', async () => {
    const { container } = render(<ReconnectNotice />)
    expect(container).toHaveTextContent(
      'Google Calendar stopped working. Reconnect it in Settings.',
    )
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/settings?from=calendar#integrations',
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
