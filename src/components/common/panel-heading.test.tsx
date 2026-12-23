import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { EmptyPanel } from '@/lib/ui'
import { PanelHeading } from './panel-heading'

describe('PanelHeading', () => {
  it.each([2, 3] as const)('names a level %i heading', (level) => {
    render(<PanelHeading level={level}>Nothing here</PanelHeading>)
    expect(screen.getByRole('heading', { level, name: 'Nothing here' })).toBeInTheDocument()
  })

  // The library wraps the message in a <p>, which no block element may sit in.
  it('is phrasing content, so it is valid inside an EmptyPanel message', async () => {
    const { container } = render(
      <EmptyPanel message={<PanelHeading level={2}>Nothing here</PanelHeading>} />,
    )
    const heading = screen.getByRole('heading', { level: 2, name: 'Nothing here' })
    expect(heading.tagName).toBe('SPAN')
    expect(heading.closest('p')).not.toBeNull()
    expect(await axe(container)).toHaveNoViolations()
  })
})
