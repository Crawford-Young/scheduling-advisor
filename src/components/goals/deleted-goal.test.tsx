import Link from 'next/link'
import { render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DeletedGoalNotice, noteGoalDeleted } from './deleted-goal'

function page(): React.JSX.Element {
  return (
    <>
      <input aria-label="Search" />
      <Link href="/goals/new" data-new-goal="">
        New goal
      </Link>
      <DeletedGoalNotice />
    </>
  )
}

describe('DeletedGoalNotice', () => {
  it('says nothing and takes no focus when no goal was deleted', () => {
    render(page())
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(document.body).toHaveFocus()
  })

  it('announces a deletion once, leaving focus the person has moved', async () => {
    const first = render(<input aria-label="Elsewhere" autoFocus />)
    noteGoalDeleted()
    const second = render(page())
    expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveFocus()
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Goal deleted.'))
    second.unmount()
    first.unmount()

    render(page())

    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(document.body).toHaveFocus()
  })
})
