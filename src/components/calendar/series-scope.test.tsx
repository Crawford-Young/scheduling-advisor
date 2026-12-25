import * as React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axe } from 'jest-axe'
import { useSeriesScope, type SeriesScope, type SeriesScopeContext } from './series-scope'

// cybond-specs#26 part 2: changing one occurrence of a series asks whether the
// change is for "This event" or "All in series". `ask` resolves 'one', 'all',
// or null for any other close (Cancel, Escape, a newer question, unmount).
// cybond-specs#46: a series with per-day variants also offers "Every <Weekday>"
// (the occurrence's weekday and its time that day, named by the caller), which
// resolves 'day'.

afterEach(cleanup)

type Answer = SeriesScope | null

const latest: { ask?: (ctx: SeriesScopeContext) => Promise<Answer> } = {}

function Harness({
  ctx,
  onResult,
}: {
  readonly ctx: SeriesScopeContext
  readonly onResult: (answer: Answer) => void
}): React.JSX.Element {
  const { ask, dialog } = useSeriesScope()
  React.useEffect(() => {
    latest.ask = ask
  }, [ask])
  return (
    <main>
      <button type="button" onClick={() => void ask(ctx).then(onResult)}>
        ask
      </button>
      {dialog}
    </main>
  )
}

function setup(ctx: SeriesScopeContext): { readonly results: Answer[] } {
  const results: Answer[] = []
  render(<Harness ctx={ctx} onResult={(answer) => results.push(answer)} />)
  return { results }
}

describe('useSeriesScope', () => {
  it('asks about a move and resolves "one" on This event', async () => {
    const user = userEvent.setup()
    const { results } = setup({ title: 'Run', action: 'move' })
    await user.click(screen.getByRole('button', { name: 'ask' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName('This event repeats')
    expect(dialog).toHaveAccessibleDescription(
      'Move only this "Run", or this one and every upcoming one in its series?',
    )
    await user.click(screen.getByRole('button', { name: 'This event' }))

    await waitFor(() => expect(results).toEqual(['one']))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('asks about an edit and resolves "all" on All in series', async () => {
    const user = userEvent.setup()
    const { results } = setup({ title: 'Run', action: 'edit' })
    await user.click(screen.getByRole('button', { name: 'ask' }))

    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
      'Save the changes to only this "Run", or to this one and every upcoming one in its series?',
    )
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() => expect(results).toEqual(['all']))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('resolves null on Cancel', async () => {
    const user = userEvent.setup()
    const { results } = setup({ title: 'Run', action: 'move' })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(results).toEqual([null]))
  })

  it("the browser's Back answers as Cancel does and stays on the page (#799)", async () => {
    const user = userEvent.setup()
    window.history.pushState({}, '', '/before')
    window.history.pushState({}, '', '/calendar')
    const { results } = setup({ title: 'Run', action: 'edit' })
    const before = window.history.length
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    await waitFor(() => expect(window.history.length).toBeGreaterThan(before))

    act(() => window.history.back())

    await waitFor(() => expect(results).toEqual([null]))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(window.location.pathname).toBe('/calendar')
  })

  it('resolves null on Escape and keeps the key from reaching the calendar', async () => {
    const user = userEvent.setup()
    const { results } = setup({ title: 'Run', action: 'move' })
    let calendarSawEscape = false
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) calendarSawEscape = true
    }
    document.addEventListener('keydown', onKey)
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    await user.keyboard('{Escape}')
    document.removeEventListener('keydown', onKey)

    await waitFor(() => expect(results).toEqual([null]))
    expect(calendarSawEscape).toBe(false)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('keeps all three buttons at the 44px hit area', async () => {
    const user = userEvent.setup()
    setup({ title: 'Run', action: 'move' })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    for (const name of ['Cancel', 'This event', 'All in series']) {
      expect(screen.getByRole('button', { name })).toHaveClass('h-11')
    }
  })

  it('offers no "Every <Weekday>" when no weekday is named', async () => {
    const user = userEvent.setup()
    setup({ title: 'Run', action: 'move' })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    expect(screen.queryByRole('button', { name: /^Every / })).not.toBeInTheDocument()
  })

  describe('on a series with per-day variants', () => {
    it('offers "Every <Weekday>" between the two, and it resolves "day"', async () => {
      const user = userEvent.setup()
      const { results } = setup({
        title: 'Run',
        action: 'move',
        weekday: { name: 'Monday', time: '07:00' },
      })
      await user.click(screen.getByRole('button', { name: 'ask' }))

      const dialog = await screen.findByRole('alertdialog')
      expect(dialog).toHaveAccessibleDescription(
        'Move only this "Run", this one and every upcoming one on a Monday at 07:00, or this one and every upcoming one in its series?',
      )
      expect(
        within(dialog)
          .getAllByRole('button')
          .map((b) => b.textContent),
      ).toEqual(['Cancel', 'This event', 'Every Monday, 07:00', 'All in series'])
      expect(screen.getByRole('button', { name: 'Every Monday, 07:00' })).toHaveClass('h-11')
      await user.click(screen.getByRole('button', { name: 'Every Monday, 07:00' }))

      await waitFor(() => expect(results).toEqual(['day']))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    })

    it('asks about an edit for the weekday too', async () => {
      const user = userEvent.setup()
      const { results } = setup({
        title: 'Run',
        action: 'edit',
        weekday: { name: 'Thursday', time: '6:30 PM' },
      })
      await user.click(screen.getByRole('button', { name: 'ask' }))

      expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
        'Save the changes to only this "Run", to this one and every upcoming one on a Thursday at 6:30 PM, or to this one and every upcoming one in its series?',
      )
      await user.click(screen.getByRole('button', { name: 'All in series' }))
      await waitFor(() => expect(results).toEqual(['all']))
    })

    it('has no axe violations while open', async () => {
      const user = userEvent.setup()
      setup({ title: 'Run', action: 'edit', weekday: { name: 'Monday', time: '07:00' } })
      await user.click(screen.getByRole('button', { name: 'ask' }))
      await screen.findByRole('alertdialog')
      expect(
        await axe(document.body, { rules: { 'aria-hidden-focus': { enabled: false } } }),
      ).toHaveNoViolations()
    })
  })

  it('declines a pending question when a new one replaces it', async () => {
    const user = userEvent.setup()
    const { results } = setup({ title: 'Run', action: 'move' })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    let second: Answer | undefined
    await act(async () => {
      void latest.ask!({ title: 'Swim', action: 'edit' }).then((answer) => (second = answer))
    })
    await waitFor(() => expect(results).toEqual([null]))
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      'Save the changes to only this "Swim", or to this one and every upcoming one in its series?',
    )
    await user.click(screen.getByRole('button', { name: 'All in series' }))
    await waitFor(() => expect(second).toBe('all'))
  })

  it('ends an edit that shares more with what happens to sessions made more private', async () => {
    const user = userEvent.setup()
    const { results } = setup({ title: 'Run', action: 'edit', loosens: true })
    await user.click(screen.getByRole('button', { name: 'ask' }))

    // The line stands on its own, so the two sentences meet as they are read out.
    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
      /^Save the changes to only this "Run", or to this one and every upcoming one in its series\?\s*Sessions you made more private stay that way\.$/,
    )
    expect(screen.getByText('Sessions you made more private stay that way.')).toBeVisible()
    expect(
      await axe(document.body, { rules: { 'aria-hidden-focus': { enabled: false } } }),
    ).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() => expect(results).toEqual(['all']))
  })

  it('says it beside the "Every <Weekday>" choice too', async () => {
    const user = userEvent.setup()
    setup({
      title: 'Run',
      action: 'edit',
      weekday: { name: 'Monday', time: '07:00' },
      loosens: true,
    })
    await user.click(screen.getByRole('button', { name: 'ask' }))

    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
      /every upcoming one on a Monday.*Sessions you made more private stay that way\.$/,
    )
  })

  it('says nothing about them when the edit shares no more', async () => {
    const user = userEvent.setup()
    setup({ title: 'Run', action: 'edit', loosens: false })
    await user.click(screen.getByRole('button', { name: 'ask' }))

    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
      'Save the changes to only this "Run", or to this one and every upcoming one in its series?',
    )
  })

  it('declines a pending question when the calendar unmounts', async () => {
    const user = userEvent.setup()
    const results: Answer[] = []
    const { unmount } = render(
      <Harness ctx={{ title: 'Run', action: 'move' }} onResult={(a) => results.push(a)} />,
    )
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    unmount()
    await waitFor(() => expect(results).toEqual([null]))
  })

  it('has no axe violations while open', async () => {
    const user = userEvent.setup()
    setup({ title: 'Run', action: 'edit' })
    await user.click(screen.getByRole('button', { name: 'ask' }))
    await screen.findByRole('alertdialog')
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    expect(
      await axe(document.body, { rules: { 'aria-hidden-focus': { enabled: false } } }),
    ).toHaveNoViolations()
  })
})
