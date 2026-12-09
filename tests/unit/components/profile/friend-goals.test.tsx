import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { FriendGoals } from '@/components/profile/friend-goals'

const GOAL = { title: 'Run', status: 'On track', progressPercent: 100, targetDate: '2030-05-04' }

describe('FriendGoals status line', () => {
  it('carries no literal separator that could dangle at the end of a wrapped line', () => {
    const { container } = render(<FriendGoals goals={[GOAL]} />)
    const line = container.querySelector('li p:nth-of-type(2)')!
    expect(line.textContent).not.toContain('·')
    expect(line.className).toContain('flex-wrap')
    expect(Array.from(line.children).map((c) => c.textContent)).toEqual([
      'On track',
      '100% there',
      expect.stringContaining('Target date:'),
    ])
  })
})
