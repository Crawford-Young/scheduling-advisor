import * as React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import type { CalendarEvent, EventSelectionContext, LockedChangeContext } from '@/lib/ui'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { NOTHING_MOVED, TIME_CHANGED_ELSEWHERE } from '@/lib/time-changed'
import { ownDaysOf } from './own-days'
import { SelectionToolbar } from './selection-toolbar'

// cybond-specs#19: the multi-select toolbar. It calls the bulk server actions
// itself (never the library's per-event fan-out), asks before touching a
// locked event (the library's own flag), and a declined question changes nothing.

const moveEventsMock = vi.fn()
const deleteEventsMock = vi.fn()
const editEventsMock = vi.fn()
const toastErrorMock = vi.fn()

vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: (input: unknown) => moveEventsMock(input),
  deleteEvents: (input: unknown) => deleteEventsMock(input),
  editEvents: (input: unknown) => editEventsMock(input),
}))

// Radix Select and the date popover do not run in happy-dom: a native select
// named by the trigger's label, and a picker that offers fixed days.
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  // Renders nothing: the native select below takes its id and class.
  function SelectTrigger(props: { readonly id?: string; readonly className?: string }): null {
    void props
    return null
  }
  return {
    ...actual,
    toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      readonly value: string
      readonly onValueChange: (value: string) => void
      readonly children: React.ReactNode
    }) => {
      const trigger = React.Children.toArray(children).find(
        (c): c is React.ReactElement<{ id?: string; className?: string }> =>
          React.isValidElement(c) && c.type === SelectTrigger,
      )
      return (
        <select
          id={trigger?.props.id}
          className={trigger?.props.className}
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
        >
          {children}
        </select>
      )
    },
    SelectTrigger,
    SelectValue: () => null,
    SelectContent: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
    SelectItem: ({
      value,
      children,
    }: {
      readonly value: string
      readonly children: React.ReactNode
    }) => <option value={value}>{children}</option>,
    DatePicker: ({
      onValueChange,
      renderTrigger,
    }: {
      readonly onValueChange: (date: Date | undefined) => void
      readonly renderTrigger: (ctx: { label: string; open: boolean }) => React.ReactElement
    }) => (
      <>
        {renderTrigger({ label: '', open: false })}
        <button type="button" onClick={() => onValueChange(new Date(2026, 0, 9))}>
          pick-fri-9
        </button>
        <button type="button" onClick={() => onValueChange(new Date(2026, 0, 6, 18))}>
          pick-tue-6
        </button>
        <button type="button" onClick={() => onValueChange(new Date(2026, 2, 8))}>
          pick-sun-8-mar
        </button>
        <button type="button" onClick={() => onValueChange(undefined)}>
          pick-none
        </button>
      </>
    ),
  }
})

// Tue 6 Jan 09:00-10:00 and Wed 7 Jan 14:00-15:30, local wall clock.
const RUN: CalendarEvent = {
  id: 'a',
  title: 'Run',
  start: new Date(2026, 0, 6, 9).toISOString(),
  end: new Date(2026, 0, 6, 10).toISOString(),
}
const WORK: CalendarEvent = {
  id: 'b',
  title: 'Work',
  start: new Date(2026, 0, 7, 14).toISOString(),
  end: new Date(2026, 0, 7, 15, 30).toISOString(),
}
// WORK as the library holds it once its chip is locked (marked fixed).
const LOCKED_WORK: CalendarEvent = { ...WORK, locked: true }

interface Setup {
  readonly ctx: EventSelectionContext
  readonly confirmFixed: ReturnType<typeof vi.fn<(c: LockedChangeContext) => Promise<boolean>>>
  readonly onChanged: ReturnType<typeof vi.fn<() => void>>
  readonly onDeleted: ReturnType<typeof vi.fn<(count: number) => void>>
}

function setup({
  events: stored = [WORK, RUN],
  lockedIds = [],
  answer = true,
}: {
  /** As stored; the toolbar gets them as the calendar shows them. */
  readonly events?: readonly CalendarEvent[]
  /** Ids the LIBRARY holds locked (its own copy, toggled at once by the chip). */
  readonly lockedIds?: readonly string[]
  readonly answer?: boolean
} = {}): Setup {
  const ownDays = ownDaysOf(stored)
  const ctx: EventSelectionContext = {
    selectedEvents: ownDays.rows.map((e) =>
      lockedIds.includes(e.id) ? { ...e, locked: true } : e,
    ),
    clear: vi.fn(),
    moveByDays: vi.fn(),
    deleteSelected: vi.fn(),
    editSelected: vi.fn(),
  }
  const confirmFixed = vi.fn<(c: LockedChangeContext) => Promise<boolean>>(() =>
    Promise.resolve(answer),
  )
  const onChanged = vi.fn<() => void>()
  const onDeleted = vi.fn<(count: number) => void>()
  render(
    <main>
      <SelectionToolbar
        ctx={ctx}
        confirmFixed={confirmFixed}
        onChanged={onChanged}
        ownDays={ownDays}
        onDeleted={onDeleted}
      />
    </main>,
  )
  return { ctx, confirmFixed, onChanged, onDeleted }
}

/** An event's time as its chip shows it, sent with a move. */
function seen({ start, end }: CalendarEvent) {
  return { startAt: start, endAt: end, allDay: false }
}

function expectNoLibraryFanOut(ctx: EventSelectionContext): void {
  expect(ctx.moveByDays).not.toHaveBeenCalled()
  expect(ctx.deleteSelected).not.toHaveBeenCalled()
  expect(ctx.editSelected).not.toHaveBeenCalled()
}

beforeEach(() => {
  moveEventsMock.mockReset().mockResolvedValue({ data: [] })
  deleteEventsMock.mockReset().mockResolvedValue({ data: { count: 2 } })
  editEventsMock.mockReset().mockResolvedValue({ data: [] })
  toastErrorMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe('SelectionToolbar', () => {
  it('counts the selection and keeps every control at 44px', async () => {
    setup()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    for (const name of ['Move to…', 'Edit…', 'Delete', 'Clear']) {
      expect(screen.getByRole('button', { name })).toHaveClass('h-11')
    }
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('Clear only clears the selection', async () => {
    const user = userEvent.setup()
    const { ctx, onChanged } = setup()
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(ctx.clear).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
    expectNoLibraryFanOut(ctx)
  })

  describe('Move to…', () => {
    it('moves an all-day event made in another zone by its own days', async () => {
      const user = userEvent.setup()
      // January 7, stored as whole days of a zone two hours ahead of this one.
      const HOURS = 2 * 60 * 60_000
      const at = (day: number, minutes: number): number =>
        new Date(2026, 0, day, 0, minutes).getTime()
      const start = new Date(at(7, 0) - HOURS).toISOString()
      const end = new Date(at(8, -1) - HOURS).toISOString()
      setup({ events: [{ ...RUN, start, end, allDay: true }] })
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() => expect(moveEventsMock).toHaveBeenCalledTimes(1))
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: RUN.id,
            startAt: new Date(at(9, 0)).toISOString(),
            endAt: new Date(at(10, -1)).toISOString(),
            timeSeen: { startAt: start, endAt: end, allDay: true },
          },
        ],
      })
    })

    it('shifts every event by the days from the earliest selected start', async () => {
      const user = userEvent.setup()
      const { ctx, confirmFixed, onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'b',
            startAt: new Date(2026, 0, 10, 14).toISOString(),
            endAt: new Date(2026, 0, 10, 15, 30).toISOString(),
            timeSeen: seen(WORK),
          },
          {
            id: 'a',
            startAt: new Date(2026, 0, 9, 9).toISOString(),
            endAt: new Date(2026, 0, 9, 10).toISOString(),
            timeSeen: seen(RUN),
          },
        ],
      })
      expect(confirmFixed).not.toHaveBeenCalled()
      expect(ctx.clear).toHaveBeenCalledTimes(1)
      expectNoLibraryFanOut(ctx)
    })

    it('keeps the length of an event whose hour the clocks skip on the new day', async () => {
      // New York skips 2:00-3:00 on Sun 8 Mar 2026.
      vi.stubEnv('TZ', 'America/New_York')
      const early = {
        ...RUN,
        start: new Date(2026, 2, 7, 2).toISOString(),
        end: new Date(2026, 2, 7, 3).toISOString(),
      }
      const user = userEvent.setup()
      const { onChanged } = setup({ events: [early] })
      await user.click(screen.getByRole('button', { name: 'pick-sun-8-mar' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'a',
            startAt: '2026-03-08T07:00:00.000Z',
            endAt: '2026-03-08T08:00:00.000Z',
            timeSeen: seen(early),
          },
        ],
      })
    })

    it('does nothing when the picked day is the earliest day, or nothing is picked', async () => {
      const user = userEvent.setup()
      const { ctx, onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'pick-tue-6' }))
      await user.click(screen.getByRole('button', { name: 'pick-none' }))
      expect(moveEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    it('asks about the fixed events first and sends allowFixed once confirmed', async () => {
      const user = userEvent.setup()
      const { confirmFixed, onChanged } = setup({ lockedIds: ['b'] })
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalled())
      expect(confirmFixed).toHaveBeenCalledWith({ action: 'move', events: [LOCKED_WORK], total: 2 })
      expect(moveEventsMock).toHaveBeenCalledWith(expect.objectContaining({ allowFixed: true }))
    })

    it('changes nothing when the fixed question is declined', async () => {
      const user = userEvent.setup()
      const { ctx, confirmFixed, onChanged } = setup({ lockedIds: ['b'], answer: false })
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() => expect(confirmFixed).toHaveBeenCalled())
      expect(moveEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    const refused = (current: object): object => ({
      error: TIME_CHANGED_ELSEWHERE,
      current,
      retimed: [{ id: 'a', current }],
    })

    it('moves to the picked day keeping a time changed elsewhere since', async () => {
      const current = { ...seen(RUN), endAt: new Date(2026, 0, 6, 11).toISOString() }
      moveEventsMock.mockResolvedValueOnce(refused(current))
      const user = userEvent.setup()
      const { ctx } = setup()
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() => expect(ctx.clear).toHaveBeenCalled())
      expect(moveEventsMock).toHaveBeenCalledTimes(2)
      expect(moveEventsMock).toHaveBeenLastCalledWith({
        moves: [
          expect.objectContaining({ id: 'b', timeSeen: seen(WORK) }),
          {
            id: 'a',
            startAt: new Date(2026, 0, 9, 9).toISOString(),
            endAt: new Date(2026, 0, 9, 11).toISOString(),
            timeSeen: current,
          },
        ],
      })
      expect(toastErrorMock).not.toHaveBeenCalled()
    })

    it('says nothing moved, keeping the selection, when one became all-day', async () => {
      moveEventsMock.mockResolvedValueOnce(refused({ ...seen(RUN), allDay: true }))
      const user = userEvent.setup()
      const { ctx, onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(NOTHING_MOVED))
      expect(moveEventsMock).toHaveBeenCalledTimes(1)
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    it.each([
      ['Nothing was moved: an event has been deleted.', [WORK, RUN]],
      ['This event has been deleted.', [RUN]],
    ])('says "%s" for a move of what is gone, and resyncs', async (text, events) => {
      moveEventsMock.mockResolvedValueOnce({ error: 'Not found' })
      const user = userEvent.setup()
      const { ctx, onChanged } = setup({ events })
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(text))
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    it('toasts a failed move, keeps the selection and still resyncs', async () => {
      moveEventsMock.mockResolvedValueOnce({ error: 'Too many requests' })
      const user = userEvent.setup()
      const { ctx, onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith('Could not move events — calendar restored'),
      )
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(ctx.clear).not.toHaveBeenCalled()
    })
  })

  describe('Delete', () => {
    it('asks "Delete N events?" and deletes them all in one call', async () => {
      const user = userEvent.setup()
      const { ctx, onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'Delete' }))

      const dialog = await screen.findByRole('alertdialog')
      expect(dialog).toHaveAccessibleName('Delete 2 events?')
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(deleteEventsMock).toHaveBeenCalledWith({ ids: ['b', 'a'] })
      expect(ctx.clear).toHaveBeenCalledTimes(1)
      expectNoLibraryFanOut(ctx)
    })

    it('says "event" for one', async () => {
      const user = userEvent.setup()
      setup({ events: [RUN] })
      expect(screen.getByText('1 selected')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      expect(await screen.findByRole('alertdialog')).toHaveAccessibleName('Delete 1 event?')
    })

    it('Cancel deletes nothing', async () => {
      const user = userEvent.setup()
      const { onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
      )
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
      expect(deleteEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
    })

    it('with a fixed event asks only the fixed question, then deletes with allowFixed', async () => {
      const user = userEvent.setup()
      const { confirmFixed, onChanged } = setup({ lockedIds: ['b'] })
      await user.click(screen.getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalled())
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(confirmFixed).toHaveBeenCalledWith({
        action: 'delete',
        events: [LOCKED_WORK],
        total: 2,
      })
      expect(deleteEventsMock).toHaveBeenCalledWith({ ids: ['b', 'a'], allowFixed: true })
    })

    it('a declined fixed question deletes nothing', async () => {
      const user = userEvent.setup()
      const { confirmFixed, onChanged } = setup({ lockedIds: ['b'], answer: false })
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(confirmFixed).toHaveBeenCalled())
      expect(deleteEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
    })

    it.each([
      ['Nothing was deleted: an event has been deleted.', [WORK, RUN]],
      ['This event has been deleted.', [RUN]],
    ])('says "%s" for a delete of what is gone, and resyncs', async (text, events) => {
      deleteEventsMock.mockResolvedValueOnce({ error: 'Not found' })
      const user = userEvent.setup()
      const { ctx, onChanged } = setup({ events })
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
      )
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(text))
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    it.each([
      ['move', moveEventsMock, 'pick-fri-9'],
      ['delete', deleteEventsMock, 'Delete'],
    ])('says an event is fixed when a %s is refused for one', async (_, mock, button) => {
      mock.mockResolvedValueOnce({ error: 'This event is fixed' })
      const user = userEvent.setup()
      const { ctx, onChanged } = setup({ lockedIds: ['b'] })
      await user.click(screen.getByRole('button', { name: button }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith('This event is fixed'),
      )
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    it('toasts a failed delete', async () => {
      deleteEventsMock.mockResolvedValueOnce({ error: 'Too many requests' })
      const user = userEvent.setup()
      const { ctx, onChanged } = setup({ lockedIds: ['b'] })
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith('Could not delete events — calendar restored'),
      )
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    it('says the app was updated instead of the failure when the tab runs an older build (cybond-specs#49)', async () => {
      deleteEventsMock.mockRejectedValueOnce(new UnrecognizedActionError('Server Action not found'))
      const user = userEvent.setup()
      const { ctx, onChanged } = setup({ lockedIds: ['b'] })
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(toastErrorMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
      expect(ctx.clear).not.toHaveBeenCalled()
    })
  })

  describe('Edit…', () => {
    async function openEdit(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
      await user.click(screen.getByRole('button', { name: 'Edit…' }))
      return screen.findByRole('dialog')
    }

    it('starts every field on Keep, with Save off until something changes', async () => {
      const user = userEvent.setup()
      setup()
      const dialog = await openEdit(user)
      expect(dialog).toHaveAccessibleName('Edit 2 events')
      for (const name of ['Color', 'Visibility', 'Fixed']) {
        const select = within(dialog).getByRole('combobox', { name })
        expect(select).toHaveValue('keep')
        expect(select).toHaveClass('h-11')
      }
      expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    })

    it('saves only the changed fields to every selected event', async () => {
      const user = userEvent.setup()
      const { ctx, onChanged } = setup()
      const dialog = await openEdit(user)
      await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Color' }), 'default')
      await user.selectOptions(
        within(dialog).getByRole('combobox', { name: 'Visibility' }),
        'friends',
      )
      await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Fixed' }), 'fixed')
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(editEventsMock).toHaveBeenCalledWith({
        ids: ['b', 'a'],
        patch: { color: null, visibility: 'friends', fixed: true },
      })
      expect(ctx.clear).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expectNoLibraryFanOut(ctx)
    })

    it('sends a swatch colour as itself and Not fixed as fixed:false', async () => {
      const user = userEvent.setup()
      const { onChanged } = setup()
      const dialog = await openEdit(user)
      await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Color' }), 'blue')
      await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Fixed' }), 'flexible')
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalled())
      expect(editEventsMock).toHaveBeenCalledWith({
        ids: ['b', 'a'],
        patch: { color: 'blue', fixed: false },
      })
    })

    it('asks about fixed events before saving, and sends allowFixed once confirmed', async () => {
      const user = userEvent.setup()
      const { confirmFixed, onChanged } = setup({ lockedIds: ['b'] })
      const dialog = await openEdit(user)
      await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Fixed' }), 'flexible')
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalled())
      expect(confirmFixed).toHaveBeenCalledWith({ action: 'edit', events: [LOCKED_WORK], total: 2 })
      expect(editEventsMock).toHaveBeenCalledWith({
        ids: ['b', 'a'],
        patch: { fixed: false },
        allowFixed: true,
      })
    })

    it('a declined fixed question saves nothing', async () => {
      const user = userEvent.setup()
      const { confirmFixed, onChanged } = setup({ lockedIds: ['b'], answer: false })
      const dialog = await openEdit(user)
      await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Color' }), 'red')
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(confirmFixed).toHaveBeenCalled())
      expect(editEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
    })

    it('Cancel closes without saving', async () => {
      const user = userEvent.setup()
      const { onChanged } = setup()
      const dialog = await openEdit(user)
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(editEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
    })

    it.each([
      ['Nothing was changed: an event has been deleted.', [WORK, RUN]],
      ['This event has been deleted.', [RUN]],
    ])('says "%s" for an edit of what is gone, and resyncs', async (text, events) => {
      editEventsMock.mockResolvedValueOnce({ error: 'Not found' })
      const user = userEvent.setup()
      const { onChanged } = setup({ events })
      const dialog = await openEdit(user)
      await user.selectOptions(
        within(dialog).getByRole('combobox', { name: 'Visibility' }),
        'private',
      )
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(text))
      expect(onChanged).toHaveBeenCalledTimes(1)
    })

    it('toasts a failed edit', async () => {
      editEventsMock.mockResolvedValueOnce({ error: 'Too many requests' })
      const user = userEvent.setup()
      const { onChanged } = setup()
      const dialog = await openEdit(user)
      await user.selectOptions(
        within(dialog).getByRole('combobox', { name: 'Visibility' }),
        'private',
      )
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith('Could not edit events — calendar restored'),
      )
      expect(onChanged).toHaveBeenCalledTimes(1)
    })
  })

  // The fixed question keys off each selected event's own `locked` (the
  // library's copy, flipped at once by the chip), never the stored rows, which
  // lag until the refresh lands.
  describe('fixed flag source', () => {
    it('a chip just unmarked fixed gets the plain delete question, no fixed one', async () => {
      const user = userEvent.setup()
      const { confirmFixed } = setup({ events: [{ ...LOCKED_WORK, locked: false }, RUN] })
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      expect(await screen.findByRole('alertdialog')).toHaveAccessibleName('Delete 2 events?')
      expect(confirmFixed).not.toHaveBeenCalled()
    })

    it('a chip just marked fixed is asked about, and the call sends allowFixed', async () => {
      const user = userEvent.setup()
      const { confirmFixed, onChanged } = setup({ events: [RUN, LOCKED_WORK] })
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(onChanged).toHaveBeenCalled())
      expect(confirmFixed).toHaveBeenCalledWith({
        action: 'delete',
        events: [LOCKED_WORK],
        total: 2,
      })
      expect(deleteEventsMock).toHaveBeenCalledWith({ ids: ['a', 'b'], allowFixed: true })
    })
  })

  // A call in flight disables the actions (no double Delete); a thrown call
  // (network, server crash) toasts and resyncs like an error result.
  describe('in flight', () => {
    function deferred(): {
      readonly promise: Promise<unknown>
      readonly resolve: (v: unknown) => void
    } {
      let resolve: (v: unknown) => void = () => undefined
      const promise = new Promise<unknown>((r) => {
        resolve = r
      })
      return { promise, resolve }
    }

    it('disables Move to…, Edit… and Delete until the call settles', async () => {
      const pending = deferred()
      deleteEventsMock.mockReturnValueOnce(pending.promise)
      const user = userEvent.setup()
      const { onChanged } = setup({ lockedIds: ['b'] })
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(deleteEventsMock).toHaveBeenCalledTimes(1))

      expect(screen.getByRole('button', { name: 'Move to…' })).toBeDisabled()
      // Held, so they keep the focus a closing question hands back.
      for (const name of ['Edit…', 'Delete']) {
        expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true')
      }
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))
      expect(deleteEventsMock).toHaveBeenCalledTimes(1)
      expect(moveEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()

      pending.resolve({ data: { count: 2 } })
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled()
    })

    it('toasts a thrown delete, keeps the selection, resyncs and re-enables', async () => {
      deleteEventsMock.mockRejectedValueOnce(new Error('network'))
      const user = userEvent.setup()
      const { ctx, onChanged } = setup({ lockedIds: ['b'] })
      await user.click(screen.getByRole('button', { name: 'Delete' }))

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith('Could not delete events — calendar restored'),
      )
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(ctx.clear).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled()
    })

    it('toasts a thrown move and a thrown edit the same way', async () => {
      moveEventsMock.mockRejectedValueOnce(new Error('network'))
      editEventsMock.mockRejectedValueOnce(new Error('network'))
      const user = userEvent.setup()
      const { onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'pick-fri-9' }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith('Could not move events — calendar restored'),
      )

      await user.click(screen.getByRole('button', { name: 'Edit…' }))
      const dialog = await screen.findByRole('dialog')
      await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Color' }), 'red')
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith('Could not edit events — calendar restored'),
      )
      expect(onChanged).toHaveBeenCalledTimes(2)
    })
  })

  // Escape closes the toolbar's own dialog only; the selection stays.
  describe('Escape', () => {
    it('closes the delete question without deleting or clearing', async () => {
      const user = userEvent.setup()
      const { ctx, onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await screen.findByRole('alertdialog')
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
      expect(deleteEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
      expect(ctx.clear).not.toHaveBeenCalled()
    })

    it('closes the edit dialog without saving or clearing', async () => {
      const user = userEvent.setup()
      const { ctx, onChanged } = setup()
      await user.click(screen.getByRole('button', { name: 'Edit…' }))
      await screen.findByRole('dialog')
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(editEventsMock).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
      expect(ctx.clear).not.toHaveBeenCalled()
    })
  })
})

describe('SelectionToolbar — focus around Delete', () => {
  const bin = (): HTMLElement => screen.getByRole('button', { name: 'Delete' })
  const inDialog = async (name: string): Promise<HTMLElement> =>
    within(await screen.findByRole('alertdialog')).getByRole('button', { name })

  it('returns to Delete on Cancel', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(bin())

    await user.click(await inDialog('Cancel'))

    await waitFor(() => expect(bin()).toHaveFocus())
  })

  it('stays on Delete while it saves, then says how many went', async () => {
    const user = userEvent.setup()
    let done: (value: unknown) => void = () => undefined
    deleteEventsMock.mockReturnValue(new Promise((resolve) => (done = resolve)))
    const { onDeleted, ctx } = setup()
    await user.click(bin())

    await user.click(await inDialog('Delete'))

    await waitFor(() => expect(bin()).toHaveFocus())
    expect(bin()).toHaveAttribute('aria-disabled', 'true')
    await user.click(bin())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await act(async () => done({ data: { count: 2 } }))
    expect(onDeleted).toHaveBeenCalledWith(2)
    // Before the selection goes, so the events are still drawn to be counted.
    expect(onDeleted.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(ctx.clear).mock.invocationCallOrder[0]!,
    )
  })

  it('says nothing went when the delete is refused', async () => {
    const user = userEvent.setup()
    deleteEventsMock.mockResolvedValue({ error: 'no' })
    const { onDeleted, onChanged } = setup()
    await user.click(bin())

    await user.click(await inDialog('Delete'))

    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(onDeleted).not.toHaveBeenCalled()
  })
})

describe('SelectionToolbar — focus around Edit and after a pointer', () => {
  const button = (name: string): HTMLElement => screen.getByRole('button', { name })

  it.each(['Cancel', 'Escape'])('returns to Edit on %s', async (way) => {
    const user = userEvent.setup()
    setup()
    await user.click(button('Edit…'))
    const dialog = await screen.findByRole('dialog')

    if (way === 'Escape') await user.keyboard('{Escape}')
    else await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(button('Edit…')).toHaveFocus())
  })

  it.each([
    ['Edit…', 'dialog'],
    ['Delete', 'alertdialog'],
  ])('does not scroll to %s after a pointer press', async (name, role) => {
    const user = userEvent.setup()
    setup()
    const opener = button(name)
    await user.click(opener)
    const dialog = await screen.findByRole(role)
    const focus = vi.spyOn(opener, 'focus')

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(focus).toHaveBeenCalledWith({ preventScroll: true }))
  })
})
