import * as React from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import type { CalendarEvent, LockedChangeContext } from '@/lib/ui'
import { useFixedConfirm, type FixedConfirmContext } from './fixed-confirm'

// cybond-specs#19 + #9: a person may change a fixed event only after saying so.
// The hook's `confirm` is the calendar's `confirmLockedChange`: it opens one
// dialog and resolves true on the "… anyway" button, false on any other close.

afterEach(cleanup)

const GYM: CalendarEvent = {
  id: 'a',
  title: 'Work',
  start: '2026-01-06T09:00:00.000Z',
  end: '2026-01-06T17:00:00.000Z',
  locked: true,
}
const CLASS: CalendarEvent = { ...GYM, id: 'b', title: 'Class' }

interface HarnessProps {
  readonly ctx: FixedConfirmContext
  readonly onResult: (ok: boolean) => void
}

const latest: { confirm?: (ctx: LockedChangeContext) => Promise<boolean> } = {}

function Harness({ ctx, onResult }: HarnessProps): React.JSX.Element {
  const { confirm, dialog } = useFixedConfirm()
  React.useEffect(() => {
    latest.confirm = confirm
  }, [confirm])
  return (
    <main>
      <button type="button" onClick={() => void confirm(ctx).then(onResult)}>
        ask
      </button>
      {dialog}
    </main>
  )
}

function setup(ctx: FixedConfirmContext): { readonly results: boolean[] } {
  const results: boolean[] = []
  render(<Harness ctx={ctx} onResult={(ok) => results.push(ok)} />)
  return { results }
}

describe('useFixedConfirm', () => {
  it('asks to move one fixed event and resolves true on "Move anyway"', async () => {
    const user = userEvent.setup()
    const { results } = setup({ action: 'move', events: [GYM] })
    await user.click(screen.getByRole('button', { name: 'ask' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName('This is a fixed event')
    expect(dialog).toHaveAccessibleDescription('Move "Work" anyway?')
    await user.click(screen.getByRole('button', { name: 'Move anyway' }))

    await waitFor(() => expect(results).toEqual([true]))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('resolves false on Cancel', async () => {
    const user = userEvent.setup()
    const { results } = setup({ action: 'delete', events: [GYM] })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
      'Delete "Work" anyway?',
    )
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(results).toEqual([false]))
  })

  it('resolves false on Escape and keeps the key from reaching the calendar', async () => {
    const user = userEvent.setup()
    const { results } = setup({ action: 'edit', events: [GYM] })
    let calendarSawEscape = false
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) calendarSawEscape = true
    }
    document.addEventListener('keydown', onKey)
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    await user.keyboard('{Escape}')
    document.removeEventListener('keydown', onKey)

    await waitFor(() => expect(results).toEqual([false]))
    expect(calendarSawEscape).toBe(false)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('names several fixed events by count', async () => {
    const user = userEvent.setup()
    setup({ action: 'edit', events: [GYM, CLASS] })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName('These are fixed events')
    expect(dialog).toHaveAccessibleDescription('Edit 2 fixed events anyway?')
    expect(screen.getByRole('button', { name: 'Edit anyway' })).toBeInTheDocument()
  })

  // The toolbar's bulk actions apply to the WHOLE selection, so a mixed one
  // says the action covers all N, not only the fixed events.
  it('says a mixed selection covers every event, naming the one fixed event', async () => {
    const user = userEvent.setup()
    setup({ action: 'delete', events: [GYM], total: 3 })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName('This is a fixed event')
    expect(dialog).toHaveAccessibleDescription('Delete 3 events, including fixed "Work"?')
    expect(screen.getByRole('button', { name: 'Delete anyway' })).toBeInTheDocument()
  })

  it('says a mixed selection covers every event, counting several fixed ones', async () => {
    const user = userEvent.setup()
    setup({ action: 'move', events: [GYM, CLASS], total: 5 })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName('These are fixed events')
    expect(dialog).toHaveAccessibleDescription('Move 5 events, including 2 fixed events?')
  })

  it('keeps the plain wording when every event in the total is fixed', async () => {
    const user = userEvent.setup()
    setup({ action: 'edit', events: [GYM, CLASS], total: 2 })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
      'Edit 2 fixed events anyway?',
    )
  })

  it('keeps both buttons at the 44px hit area', async () => {
    const user = userEvent.setup()
    setup({ action: 'move', events: [GYM] })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    for (const name of ['Cancel', 'Move anyway']) {
      expect(screen.getByRole('button', { name })).toHaveClass('h-11')
    }
  })

  it('declines a pending question when a new one replaces it', async () => {
    const user = userEvent.setup()
    const { results } = setup({ action: 'move', events: [GYM] })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    let second: boolean | undefined
    await act(async () => {
      void latest.confirm!({ action: 'delete', events: [CLASS] }).then((ok) => (second = ok))
    })
    await waitFor(() => expect(results).toEqual([false]))
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription('Delete "Class" anyway?')
    await user.click(screen.getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(second).toBe(true))
  })

  it('declines a pending question when the calendar unmounts', async () => {
    const user = userEvent.setup()
    const results: boolean[] = []
    const { unmount } = render(
      <Harness ctx={{ action: 'move', events: [GYM] }} onResult={(ok) => results.push(ok)} />,
    )
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    unmount()
    await waitFor(() => expect(results).toEqual([false]))
  })

  it('has no axe violations while open', async () => {
    const user = userEvent.setup()
    setup({ action: 'move', events: [GYM] })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    expect(
      await axe(document.body, { rules: { 'aria-hidden-focus': { enabled: false } } }),
    ).toHaveNoViolations()
  })

  it('returns focus to the button that asked after Cancel', async () => {
    const user = userEvent.setup()
    setup({ action: 'move', events: [GYM] })
    const ask = screen.getByRole('button', { name: 'ask' })
    await user.click(ask)
    await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await waitFor(() => expect(ask).toHaveFocus())
  })

  it('returns focus to the button that asked after Escape', async () => {
    const user = userEvent.setup()
    setup({ action: 'move', events: [GYM] })
    const ask = screen.getByRole('button', { name: 'ask' })
    await user.click(ask)
    await screen.findByRole('alertdialog')
    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await waitFor(() => expect(ask).toHaveFocus())
  })
})

describe('useFixedConfirm when what asked is gone', () => {
  function Gone({ onOpenerGone }: { readonly onOpenerGone: () => void }): React.JSX.Element {
    const { confirm, dialog } = useFixedConfirm(onOpenerGone)
    const [asked, setAsked] = React.useState(false)
    const ask = (): void => {
      void confirm({ action: 'delete', events: [GYM] })
      setAsked(true)
    }
    return (
      <>
        {!asked && (
          <button type="button" onClick={ask}>
            ask
          </button>
        )}
        {dialog}
      </>
    )
  }

  it('leaves it to the caller to choose where focus goes', async () => {
    const user = userEvent.setup()
    const onOpenerGone = vi.fn()
    render(<Gone onOpenerGone={onOpenerGone} />)
    await user.click(screen.getByRole('button', { name: 'ask' }))

    await user.click(await screen.findByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(onOpenerGone).toHaveBeenCalledOnce())
  })
})
