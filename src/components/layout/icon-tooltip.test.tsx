import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { axe } from 'jest-axe'
import { IconTooltip } from './icon-tooltip'

function renderControl(): void {
  render(
    <IconTooltip label="Move up">
      <button type="button" aria-label="Move up" />
    </IconTooltip>,
  )
}

describe('IconTooltip', () => {
  it('adds no wrapper and shows nothing until the control is reached', () => {
    renderControl()
    expect(screen.getByRole('button', { name: 'Move up' })).toBeInTheDocument()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it.each(['light', 'dark'])('names the control on keyboard focus (%s)', async (theme) => {
    document.documentElement.className = theme
    renderControl()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Move up' })).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Move up')
    expect(await axe(document.body, { rules: { region: { enabled: false } } })).toHaveNoViolations()
    document.documentElement.className = ''
  })
})
