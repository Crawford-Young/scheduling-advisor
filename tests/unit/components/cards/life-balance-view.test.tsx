import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { LifeBalanceView, lifeBalanceViewPropsSchema } from '@/components/cards/life-balance-view'

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  PieChart: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  Pie: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  Cell: () => null,
  Tooltip: ({
    formatter,
    contentStyle,
  }: {
    formatter?: (v: number) => string
    contentStyle?: React.CSSProperties
  }) => {
    formatter?.(300)
    return React.createElement('div', {
      'data-testid': 'tooltip',
      'data-background': contentStyle?.backgroundColor,
      'data-border': contentStyle?.border,
    })
  },
  Legend: () => null,
}))

const baseProps = {
  categories: [
    { label: 'Health', minutes: 300, color: '#22c55e' },
    { label: 'Work', minutes: 480, color: '#3b82f6' },
    { label: 'Learning', minutes: 120, color: '#f59e0b' },
    { label: 'Rest', minutes: 480, color: '#8b5cf6' },
  ],
}

describe('LifeBalanceView', () => {
  it('renders category labels', () => {
    render(<LifeBalanceView {...baseProps} />)
    expect(screen.getByText('Health')).toBeInTheDocument()
    expect(screen.getByText('Work')).toBeInTheDocument()
  })

  // Firefox sizes a table to its content, so sr-only on the table itself leaves
  // a wide invisible box. A clipped wrapper holds at 1px in every engine.
  it('hides the data table through a wrapper, never on the table itself', () => {
    render(<LifeBalanceView {...baseProps} />)
    const table = screen.getByRole('table', { name: 'Time spent per category' })
    expect(table).not.toHaveClass('sr-only')
    expect(table.parentElement).toHaveClass('sr-only')
  })

  it('renders hours from minutes', () => {
    render(<LifeBalanceView {...baseProps} />)
    expect(screen.getByText('5.0h')).toBeInTheDocument()
  })

  // The tokens are RGB channel triplets, so only rgb() reads them; the old
  // hsl(var(--card)) named a token that does not exist and painted nothing.
  it('paints the tooltip with the surface and border tokens', () => {
    render(<LifeBalanceView {...baseProps} />)
    const tooltip = screen.getByTestId('tooltip')
    expect(tooltip).toHaveAttribute('data-background', 'rgb(var(--surface))')
    expect(tooltip).toHaveAttribute('data-border', '1px solid rgb(var(--border))')
  })

  it('passes axe accessibility check', async () => {
    const { container } = render(<LifeBalanceView {...baseProps} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('lifeBalanceViewPropsSchema', () => {
  it('validates correct props', () => {
    expect(lifeBalanceViewPropsSchema.safeParse(baseProps).success).toBe(true)
  })

  it('rejects negative minutes', () => {
    const bad = { categories: [{ label: 'X', minutes: -1, color: '#fff' }] }
    expect(lifeBalanceViewPropsSchema.safeParse(bad).success).toBe(false)
  })
})
