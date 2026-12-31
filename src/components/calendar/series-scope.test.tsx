import * as React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
const { fetchOpenedCount } = vi.hoisted(() => ({
  fetchOpenedCount: vi.fn<() => Promise<number | null>>(),
}))
vi.mock('@/lib/opened-count', () => ({ fetchOpenedCount }))

import { useSeriesScope, type SeriesScope, type SeriesScopeContext } from './series-scope'

// cybond-specs#26 part 2: changing one occurrence of a series asks whether the
// change is for "This event" or "All in series". `ask` resolves 'one', 'all',
// or null for any other close (Cancel, Escape, a newer question, unmount).
// cybond-specs#46: a series with per-day variants also offers "Every <Weekday>"
// (the occurrence's weekday and its time that day, named by the caller), which
// resolves 'day'.

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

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

  describe('an edit that shares more', () => {
    const SAVE =
      'Save the changes to only this "Run", or to this one and every upcoming one in its series?'
    const sharing: SeriesScopeContext['sharing'] = {
      opened: { visibility: 'friends' },
      level: 'friends',
      names: [],
      ask: { seriesId: 'series-1', eventId: 'event-1', visibility: 'friends' },
      includesThis: true,
    }
    beforeEach(() => {
      fetchOpenedCount.mockReset().mockResolvedValue(12)
    })

    it('asks what "All in series" does with the upcoming ones, kept unless told', async () => {
      const user = userEvent.setup()
      const { results } = setup({ title: 'Run', action: 'edit', sharing })
      await user.click(screen.getByRole('button', { name: 'ask' }))

      const line = 'With All in series, also show 12 upcoming sessions to friends?'
      expect(await screen.findByText(line)).toBeVisible()
      expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
        new RegExp(`^${SAVE.replace('?', '\\?')}\\s*${line.replace('?', '\\?')}$`),
      )
      expect(screen.getByRole('radiogroup')).toHaveAccessibleName(line)
      expect(
        screen.getByRole('radio', { name: 'Keep them as they are, this event too' }),
      ).toBeChecked()
      await user.click(screen.getByRole('button', { name: 'All in series' }))

      await waitFor(() => expect(results).toEqual(['all']))
    })

    it('answers "allShared" once told to share them, and asks afresh the next time', async () => {
      const user = userEvent.setup()
      const { results } = setup({ title: 'Run', action: 'edit', sharing })
      await user.click(screen.getByRole('button', { name: 'ask' }))
      await user.click(await screen.findByRole('radio', { name: 'Share them too' }))
      await user.click(screen.getByRole('button', { name: 'All in series' }))
      await waitFor(() => expect(results).toEqual(['allShared']))

      await user.click(screen.getByRole('button', { name: 'ask' }))
      expect(await screen.findByRole('radio', { name: /^Keep them/ })).toBeChecked()
      await user.click(screen.getByRole('button', { name: 'All in series' }))
      await waitFor(() => expect(results).toEqual(['allShared', 'all']))
    })

    it('says what "all" does while it waits, in the room of the question', async () => {
      const user = userEvent.setup()
      fetchOpenedCount.mockReturnValue(new Promise(() => undefined))
      const { results } = setup({ title: 'Run', action: 'edit', sharing })
      await user.click(screen.getByRole('button', { name: 'ask' }))

      const dialog = await screen.findByRole('alertdialog')
      const meanwhile = 'Until they are counted, upcoming sessions keep their sharing.'
      expect(within(dialog).getByText(meanwhile)).toBeVisible()
      expect(dialog).toHaveAccessibleDescription(
        new RegExp(`^${SAVE.replace('?', '\\?')}\\s*${meanwhile}$`),
      )
      const waiting = within(dialog).getByText(/^With All in series, also show/)
      expect(waiting).toHaveAttribute('aria-hidden', 'true')
      expect(waiting).toHaveClass('invisible')
      expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'All in series' }))
      await waitFor(() => expect(results).toEqual(['all']))
    })

    it('leaves the other answers as they are', async () => {
      const user = userEvent.setup()
      const { results } = setup({
        title: 'Run',
        action: 'edit',
        weekday: { name: 'Monday', time: '07:00' },
        sharing,
      })
      for (const name of ['This event', 'Every Monday, 07:00']) {
        await user.click(screen.getByRole('button', { name: 'ask' }))
        await user.click(await screen.findByRole('radio', { name: 'Share them too' }))
        await user.click(screen.getByRole('button', { name }))
      }
      await waitFor(() => expect(results).toEqual(['one', 'day']))
    })

    it('asks nothing when no session would open, or the edit shares no more', async () => {
      const user = userEvent.setup()
      fetchOpenedCount.mockResolvedValue(0)
      setup({ title: 'Run', action: 'edit', sharing })
      await user.click(screen.getByRole('button', { name: 'ask' }))
      await waitFor(() => expect(screen.getByRole('alertdialog').textContent).not.toMatch(/show/))
      expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
      expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(SAVE)
      cleanup()

      setup({ title: 'Run', action: 'edit' })
      await user.click(screen.getByRole('button', { name: 'ask' }))
      expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(SAVE)
      expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    })

    it('has no violations in either theme', async () => {
      const user = userEvent.setup()
      setup({ title: 'Run', action: 'edit', sharing })
      await user.click(screen.getByRole('button', { name: 'ask' }))
      await screen.findByText(/12 upcoming sessions/)
      const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body, options)).toHaveNoViolations()
      }
    })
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

describe('useSeriesScope after the question closes', () => {
  function Closing({ onClose }: { readonly onClose: () => void }): React.JSX.Element {
    const { ask, dialog } = useSeriesScope(onClose)
    return (
      <>
        <button type="button" onClick={() => void ask({ title: 'Run', action: 'move' })}>
          ask
        </button>
        {dialog}
      </>
    )
  }

  it.each(['Cancel', 'This event', 'All in series'])('hands focus back after %s', async (name) => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<Closing onClose={onClose} />)
    await user.click(screen.getByRole('button', { name: 'ask' }))

    await user.click(await screen.findByRole('button', { name }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })
})
