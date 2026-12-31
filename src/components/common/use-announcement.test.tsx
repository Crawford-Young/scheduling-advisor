import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useAnnouncement } from './use-announcement'

function Probe(): React.JSX.Element {
  const { announcement, announce } = useAnnouncement()
  return (
    <>
      <p role="status">{announcement}</p>
      <button onClick={() => announce('Deleted.')}>Delete</button>
    </>
  )
}

describe('useAnnouncement', () => {
  it('mounts empty and puts a repeat of the same text on the page again', async () => {
    render(<Probe />)
    const region = screen.getByRole('status')
    expect(region).toBeEmptyDOMElement()

    await userEvent.click(screen.getByRole('button'))
    const first = region.firstChild
    expect(region).toHaveTextContent('Deleted.')
    await userEvent.click(screen.getByRole('button'))

    expect(region).toHaveTextContent(/^Deleted\.$/)
    expect(region.firstChild).not.toBe(first)
  })
})
