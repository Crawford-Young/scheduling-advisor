import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useEditedPlansConfirm, type EditedPlansConfirm } from './edited-plans-confirm'

// The question a series save asks when it would remove sessions whose plan was
// edited by hand (#1152).

const SESSIONS = [
  { id: 'a', title: 'Core', date: '2026-01-06', startAt: '2026-01-06T14:05:00.000Z' },
  { id: 'b', title: 'Core', date: '2026-01-06', startAt: '2026-01-06T23:30:00.000Z' },
  { id: 'c', title: 'Long run', date: '2026-01-08', startAt: null },
]

const ORIGINAL_TZ = process.env.TZ

beforeEach(() => {
  process.env.TZ = 'America/New_York'
})

afterEach(() => {
  cleanup()
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

let api: EditedPlansConfirm

function Harness({
  onApi,
  use24h,
}: {
  readonly onApi: (latest: EditedPlansConfirm) => void
  readonly use24h?: boolean
}): React.JSX.Element {
  const api = useEditedPlansConfirm(use24h)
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

async function open(use24h?: boolean): Promise<{ readonly answer: Promise<boolean> }> {
  render(
    <Harness
      use24h={use24h}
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

// ICU puts a narrow no-break space before AM/PM.
function listed(): string[] {
  return screen.getAllByRole('listitem').map((item) => (item.textContent ?? '').replace(/\s/g, ' '))
}

describe('useEditedPlansConfirm', () => {
  it('names every session with its date and time, an all-day one by its date, with Cancel focused', async () => {
    await open()

    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Edited plans would be lost')
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      'This change would lose the edited plan on these 3 sessions.',
    )
    expect(listed()).toEqual([
      'Core, Tue, Jan 6, 9:05 AM',
      'Core, Tue, Jan 6, 6:30 PM',
      'Long run, Thu, Jan 8',
    ])
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  })

  it('reads the times on the 24-hour clock when asked', async () => {
    await open(true)

    expect(listed()).toEqual([
      'Core, Tue, Jan 6, 09:05',
      'Core, Tue, Jan 6, 18:30',
      'Long run, Thu, Jan 8',
    ])
  })

  it('takes a timed session’s day from the zone its time is shown in', async () => {
    process.env.TZ = 'Asia/Tokyo'
    await open()

    expect(listed()).toEqual([
      'Core, Tue, Jan 6, 11:05 PM',
      'Core, Wed, Jan 7, 8:30 AM',
      'Long run, Thu, Jan 8',
    ])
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
