import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, describe, expect, it } from 'vitest'
import { useEditedPlansConfirm, type EditedPlansConfirm } from './edited-plans-confirm'

// The question a series save asks when it would remove sessions whose plan was
// edited by hand (#1152).

const SESSIONS = [
  { id: 'a', title: 'Core', date: '2026-01-06' },
  { id: 'b', title: 'Long run', date: '2026-01-08' },
]

afterEach(cleanup)

let api: EditedPlansConfirm

function Harness({
  onApi,
}: {
  readonly onApi: (latest: EditedPlansConfirm) => void
}): React.JSX.Element {
  const api = useEditedPlansConfirm()
  onApi(api)
  return (
    <>
      <button type="button" onClick={() => api.remember()}>
        Save
      </button>
      {api.dialog}
    </>
  )
}

async function open(): Promise<{ readonly answer: Promise<boolean> }> {
  render(
    <Harness
      onApi={(latest) => {
        api = latest
      }}
    />,
  )
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  let answer!: Promise<boolean>
  act(() => {
    answer = api.confirm(SESSIONS)
  })
  await screen.findByRole('alertdialog')
  return { answer }
}

describe('useEditedPlansConfirm', () => {
  it('names every session with its date, with Cancel focused', async () => {
    await open()

    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Edited plans would be lost')
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      'This change would lose the edited plan on these sessions.',
    )
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Core, Tue, Jan 6',
      'Long run, Thu, Jan 8',
    ])
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  })

  it('answers true for "Save anyway" and returns focus to the opener', async () => {
    const { answer } = await open()

    await userEvent.click(screen.getByRole('button', { name: 'Save anyway' }))

    await expect(answer).resolves.toBe(true)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus())
  })

  it.each([
    ['Cancel', () => userEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => userEvent.keyboard('{Escape}')],
  ])('answers false for %s', async (_, close) => {
    const { answer } = await open()

    await close()

    await expect(answer).resolves.toBe(false)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('answers false to a question a newer one replaces', async () => {
    const { answer } = await open()

    act(() => {
      void api.confirm(SESSIONS.slice(0, 1))
    })

    await expect(answer).resolves.toBe(false)
  })

  it('answers false when it unmounts', async () => {
    const view = renderHook(() => useEditedPlansConfirm())
    let answer!: Promise<boolean>
    act(() => {
      answer = view.result.current.confirm(SESSIONS)
    })

    view.unmount()

    await expect(answer).resolves.toBe(false)
  })

  it('has no axe violations while open', async () => {
    await open()

    expect(
      await axe(document.body, { rules: { 'aria-hidden-focus': { enabled: false } } }),
    ).toHaveNoViolations()
  })
})
