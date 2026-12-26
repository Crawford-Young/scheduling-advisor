import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { ReconnectNotice } from './reconnect-notice'

describe('ReconnectNotice', () => {
  it.each([
    ['google', 'Google'],
    ['outlook', 'Outlook'],
  ] as const)(
    'says access to the %s calendar is gone and links to where to reconnect or disconnect',
    async (provider, name) => {
      const { container } = render(<ReconnectNotice provider={provider} />)
      expect(container).toHaveTextContent(
        `Cybond no longer has access to ${name} Calendar. Reconnect or disconnect it in Settings.`,
      )
      expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute(
        'href',
        '/settings?from=calendar#integrations',
      )
      expect(await axe(container)).toHaveNoViolations()
    },
  )
})
