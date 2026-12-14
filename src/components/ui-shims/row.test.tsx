import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { axe } from 'jest-axe'
import { Row } from './row'

describe('Row', () => {
  it('shows its label and description', () => {
    render(<Row label="24-hour time" description="Display times as 14:00." />)
    expect(screen.getByText('24-hour time')).toBeInTheDocument()
    expect(screen.getByText('Display times as 14:00.')).toBeInTheDocument()
  })

  it('gives the description the id a control can point at', () => {
    render(<Row label="Share" description="Help text" descriptionId="share-help" />)
    expect(screen.getByText('Help text')).toHaveAttribute('id', 'share-help')
  })

  it('renders no description line when none is given', () => {
    const { container } = render(<Row label="Name" />)
    expect(container.querySelectorAll('p')).toHaveLength(0)
  })

  it('labels a trailing control through htmlFor', () => {
    render(<Row label="Auto-delete" htmlFor="ttl" trailing={<input id="ttl" type="checkbox" />} />)
    expect(screen.getByLabelText('Auto-delete')).toHaveAttribute('id', 'ttl')
  })

  it('renders the label as plain text when there is no control to point at', () => {
    render(<Row label="Different hours on" />)
    expect(screen.getByText('Different hours on').tagName).toBe('SPAN')
  })

  it('is at least 48px tall, with the label column taking the free width', () => {
    const { container } = render(<Row label="Name" trailing={<button>Go</button>} />)
    const row = container.firstElementChild as HTMLElement
    expect(row.className).toContain('min-h-12')
    expect(screen.getByText('Name').parentElement?.className).toContain('flex-1')
  })

  it('places leading content before the label and trailing content after it', () => {
    render(
      <Row label="Middle" leading={<span>Lead</span>} trailing={<span>Trail</span>}>
        <span>Under</span>
      </Row>,
    )
    const order = ['Lead', 'Middle', 'Trail', 'Under'].map((text) => screen.getByText(text))
    for (let i = 1; i < order.length; i += 1) {
      expect(
        order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    }
  })

  it('renders children full width under the row', () => {
    render(
      <Row label="Name">
        <span>Under</span>
      </Row>,
    )
    expect(screen.getByText('Under').parentElement?.className).toContain('w-full')
  })

  it('keeps trailing inline unless asked to stack it', () => {
    render(<Row label="Name" trailing={<button>Go</button>} />)
    expect(screen.getByText('Go').parentElement?.className ?? '').not.toContain('max-md:w-full')
  })

  it('drops stacked trailing content onto its own full-width line on phones', () => {
    render(<Row label="Name" stackTrailing trailing={<button>Go</button>} />)
    const wrapper = screen.getByText('Go').parentElement as HTMLElement
    expect(wrapper.className).toContain('max-md:w-full')
  })

  it('takes extra classes on its root', () => {
    const { container } = render(<Row label="Name" className="extra" />)
    expect(container.firstElementChild).toHaveClass('extra')
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <Row
        label="Auto-delete"
        htmlFor="ttl"
        description="Help"
        descriptionId="ttl-help"
        trailing={<input id="ttl" type="checkbox" aria-describedby="ttl-help" />}
      />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
