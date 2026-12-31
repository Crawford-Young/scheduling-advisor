import { render, screen, waitFor, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import type { EntryView } from '@/lib/goals/view'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { NOTHING_SAVED } from '@/lib/refusals'
import { ENTRY_DELETE_FAILED, ENTRY_GONE } from '@/lib/schemas/goals'
import { EntryList } from './entry-list'

const refreshMock = vi.hoisted(() => vi.fn())
const deleteMock = vi.hoisted(() => vi.fn())
const updateMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/measures', () => ({
  deleteMeasureEntry: (input: unknown) => deleteMock(input),
  saveMeasureEntryChanges: (input: unknown) => updateMock(input),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (...shown: unknown[]) => toastErrorMock(...shown) },
}))

const MEASURE_ID = '33333333-3333-4333-8333-333333333333'
const TODAY = '2027-02-18'
const MEASURE = {
  id: MEASURE_ID,
  name: 'Distance',
  dimension: 'distance',
  freeUnit: null,
  inputUnit: 'mi',
} as const
const ENTRIES: readonly EntryView[] = [
  {
    id: 'e2',
    date: '2027-02-16',
    dateLabel: 'Feb 16, 2027',
    value: 10,
    typed: 6.21,
    amount: '6.21 mi',
    note: 'Hills',
  },
  {
    id: 'e1',
    date: '2027-02-14',
    dateLabel: 'Feb 14, 2027',
    value: 18,
    typed: 11.18,
    amount: '11.18 mi',
    note: null,
  },
]

beforeEach(() => {
  refreshMock.mockReset()
  deleteMock.mockReset()
  updateMock.mockReset()
  toastErrorMock.mockReset()
})

describe('EntryList', () => {
  it('lists each entry with its date, amount and note', () => {
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const items = within(screen.getByRole('list', { name: 'Distance entries' })).getAllByRole(
      'listitem',
    )
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('Feb 16, 2027'),
      expect.stringContaining('Feb 14, 2027'),
    ])
    expect(items[0]).toHaveTextContent('6.21 mi')
    expect(items[0]).toHaveTextContent('Hills')
    expect(screen.queryByText(/Showing the newest/)).not.toBeInTheDocument()
  })

  it('sets the amount and date in the mono face, not the note', () => {
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    expect(screen.getByText('6.21 mi').closest('p')).toHaveClass('font-mono')
    expect(screen.getByText('Hills').closest('.font-mono')).toBeNull()
  })

  it('says how many it shows when the log is longer', () => {
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={80} />)
    expect(screen.getByText('Showing the newest 2 of 80 entries.')).toBeInTheDocument()
  })

  it('says so when there are no entries', () => {
    render(<EntryList measure={MEASURE} today={TODAY} entries={[]} totalEntries={0} />)
    expect(screen.getByText('No entries yet.')).toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('deletes an entry only after confirming, then refreshes', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: { id: 'e1' } })
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 11.18 mi on Feb 14, 2027' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this entry?' })
    expect(dialog).toHaveClass(...DIALOG_GUTTER_CLASS.split(' '))
    expect(dialog).toHaveTextContent('11.18 mi on Feb 14, 2027')
    expect(deleteMock).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(deleteMock).toHaveBeenCalledWith({ id: 'e1' })
  })

  it.each(['Too many requests', NOTHING_SAVED])(
    'keeps the entry usable and says the delete failed on "%s"',
    async (error) => {
      const user = userEvent.setup()
      deleteMock.mockResolvedValue({ error })
      render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
      const remove = screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' })
      await user.click(remove)
      await user.click(await screen.findByRole('button', { name: 'Delete' }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith('Could not delete the entry. Try again.'),
      )
      expect(refreshMock).not.toHaveBeenCalled()
      expect(remove).not.toHaveAttribute('aria-disabled', 'true')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  it('reads the page again, calling nothing a failure, when the entry is already gone', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ error: ENTRY_GONE })
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Entry deleted.')
  })

  it.each([
    ['no answer came', () => deleteMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))],
    [
      'the delete answered that it failed',
      () => deleteMock.mockResolvedValueOnce({ error: ENTRY_DELETE_FAILED }),
    ],
  ])('says in the row that it cannot tell, until a reload, when %s', async (_name, answer) => {
    const user = userEvent.setup()
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined)
    answer()
    const { container, rerender } = render(
      <EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />,
    )
    const remove = screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' })
    const edit = screen.getByRole('button', { name: 'Edit 6.21 mi on Feb 16, 2027' })
    await user.click(remove)
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const row = remove.closest('li')!
    const alert = await within(row).findByRole('alert')
    expect(alert).toHaveTextContent("We couldn't tell if this was deleted. Reload to see.")
    await user.click(within(alert).getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalledOnce()
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()

    // A newer read of the page leaves it standing, and the row sends nothing more.
    rerender(<EntryList measure={MEASURE} today={TODAY} entries={[...ENTRIES]} totalEntries={2} />)
    expect(within(row).getByRole('alert')).toBeInTheDocument()
    for (const button of [remove, edit]) {
      expect(button).toHaveAttribute('aria-disabled', 'true')
      await user.click(button)
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    }
    expect(deleteMock).toHaveBeenCalledOnce()
    expect(await axe(container)).toHaveNoViolations()

    // Another row stays usable.
    deleteMock.mockResolvedValueOnce({ data: { id: 'e1' } })
    const other = screen.getByRole('button', { name: 'Delete 11.18 mi on Feb 14, 2027' })
    expect(other).not.toHaveAttribute('aria-disabled', 'true')
    await user.click(other)
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(deleteMock).toHaveBeenLastCalledWith({ id: 'e1' })
  })

  it.each([
    ['edit dialog', 'Edit 6.21 mi on Feb 16, 2027', 'dialog'],
    ['second confirmation', 'Delete 6.21 mi on Feb 16, 2027', 'alertdialog'],
  ] as const)(
    'closes an %s of the row when its delete gets no clear answer',
    async (_name, opener, role) => {
      const user = userEvent.setup()
      let fail: (error: Error) => void = () => undefined
      deleteMock.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)))
      render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
      await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
      await user.click(await screen.findByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
      await user.click(screen.getByRole('button', { name: opener }))
      await screen.findByRole(role)
      await act(async () => fail(new TypeError('Failed to fetch')))
      await waitFor(() => expect(screen.queryByRole(role)).not.toBeInTheDocument())
      expect(deleteMock).toHaveBeenCalledOnce()
      expect(updateMock).not.toHaveBeenCalled()
    },
  )

  it('says the app was updated instead of "Try again" when the tab runs an older build (cybond-specs#49)', async () => {
    const user = userEvent.setup()
    deleteMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('cancelling leaves the entry alone', async () => {
    const user = userEvent.setup()
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('edits an entry in a dialog through saveMeasureEntryChanges, then closes and refreshes', async () => {
    const user = userEvent.setup()
    updateMock.mockResolvedValue({ data: { id: 'e1' } })
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Edit 11.18 mi on Feb 14, 2027' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit entry' })
    expect(dialog).toHaveClass(...DIALOG_GUTTER_CLASS.split(' '))
    const form = within(dialog).getByRole('form', { name: 'Edit Distance entry' })
    expect(within(form).getByLabelText('Value (mi)')).toHaveValue('11.18')
    expect(within(form).getByLabelText('Date')).toHaveValue('2027-02-14')
    await user.type(within(form).getByLabelText('Note (optional)'), 'Long run')
    await user.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(updateMock).toHaveBeenCalledWith({ id: 'e1', note: 'Long run' })
    expect(refreshMock).toHaveBeenCalled()
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('keeps the edit dialog open on a refusal, and closing it saves nothing', async () => {
    const user = userEvent.setup()
    updateMock.mockResolvedValue({ error: 'Entry not found' })
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Edit 6.21 mi on Feb 16, 2027' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit entry' })
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Entry not found')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(updateMock).toHaveBeenCalledTimes(1)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('keeps an entry from being saved again after a lost answer, and leaves the others be', async () => {
    const user = userEvent.setup()
    updateMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const open = async (name: string): Promise<ReturnType<typeof within>> => {
      await user.click(screen.getByRole('button', { name }))
      return within(await screen.findByRole('dialog', { name: 'Edit entry' }))
    }
    let dialog = await open('Edit 6.21 mi on Feb 16, 2027')
    await user.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    dialog = await open('Edit 6.21 mi on Feb 16, 2027')
    expect(dialog.getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    await user.click(dialog.getByRole('button', { name: 'Save' }))
    expect(updateMock).toHaveBeenCalledOnce()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    dialog = await open('Edit 11.18 mi on Feb 14, 2027')
    expect(dialog.queryByRole('alert')).not.toBeInTheDocument()
    expect(dialog.getByRole('button', { name: 'Save' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })

  it('returns focus to the row Edit button when the edit dialog closes on Escape', async () => {
    const user = userEvent.setup()
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const edit = screen.getByRole('button', { name: 'Edit 11.18 mi on Feb 14, 2027' })
    await user.click(edit)
    await screen.findByRole('dialog', { name: 'Edit entry' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(edit).toHaveFocus()
  })

  it('returns focus to the row Edit button after a save closes the dialog', async () => {
    const user = userEvent.setup()
    updateMock.mockResolvedValue({ data: { id: 'e2' } })
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const edit = screen.getByRole('button', { name: 'Edit 6.21 mi on Feb 16, 2027' })
    await user.click(edit)
    const dialog = await screen.findByRole('dialog', { name: 'Edit entry' })
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(edit).toHaveFocus()
  })

  it('returns focus to the row Delete button when the delete dialog closes', async () => {
    const user = userEvent.setup()
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const remove = screen.getByRole('button', { name: 'Delete 11.18 mi on Feb 14, 2027' })
    await user.click(remove)
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(remove).toHaveFocus()
    await user.click(remove)
    await screen.findByRole('alertdialog', { name: 'Delete this entry?' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(remove).toHaveFocus()
  })

  it('returns focus to the row Delete button after a confirmed delete fails', async () => {
    const user = userEvent.setup()
    let settle: (result: unknown) => void = () => undefined
    deleteMock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const remove = screen.getByRole('button', { name: 'Delete 11.18 mi on Feb 14, 2027' })
    await user.click(remove)
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(remove).toHaveFocus()
    settle({ error: 'Too many requests' })
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(remove).toHaveFocus()
  })

  it('sends a delete of another entry confirmed while the first is out', async () => {
    const user = userEvent.setup()
    const settle: ((result: unknown) => void)[] = []
    deleteMock.mockImplementation(() => new Promise((resolve) => settle.push(resolve)))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    for (const name of ['Delete 11.18 mi on Feb 14, 2027', 'Delete 6.21 mi on Feb 16, 2027']) {
      await user.click(screen.getByRole('button', { name }))
      await user.click(await screen.findByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    }
    expect(deleteMock.mock.calls).toEqual([[{ id: 'e1' }], [{ id: 'e2' }]])
    await act(async () => settle[0]!({ data: { id: 'e1' } }))
    await act(async () => settle[1]!({ error: 'Too many requests' }))
    expect(refreshMock).toHaveBeenCalledOnce()
    expect(toastErrorMock).toHaveBeenCalledOnce()
  })

  it('sends one delete of an entry confirmed twice, and another once the first was refused', async () => {
    const user = userEvent.setup()
    let settle: (result: unknown) => void = () => undefined
    deleteMock.mockImplementation(() => new Promise((resolve) => (settle = resolve)))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const confirm = async (): Promise<void> => {
      await user.click(screen.getByRole('button', { name: 'Delete 11.18 mi on Feb 14, 2027' }))
      await user.click(await screen.findByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    }
    await confirm()
    await confirm()
    expect(deleteMock).toHaveBeenCalledOnce()
    await act(async () => settle({ error: 'Too many requests' }))
    await confirm()
    expect(deleteMock).toHaveBeenCalledTimes(2)
  })

  it('a save answered after its dialog closed leaves the next entry’s dialog and text be', async () => {
    const user = userEvent.setup()
    let failDelete: (error: Error) => void = () => undefined
    const settle: ((result: unknown) => void)[] = []
    deleteMock.mockReturnValue(new Promise((_resolve, reject) => (failDelete = reject)))
    updateMock.mockImplementation(() => new Promise((resolve) => settle.push(resolve)))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Edit 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Save' }))
    // The one way out during a save: the entry's own delete got no clear answer.
    await act(async () => failDelete(new TypeError('Failed to fetch')))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Edit 11.18 mi on Feb 14, 2027' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit entry' }))
    await user.type(dialog.getByLabelText('Note (optional)'), 'Long run')
    await user.click(dialog.getByRole('button', { name: 'Save' }))
    await act(async () => settle[0]!({ data: { id: 'e2' } }))
    expect(dialog.getByLabelText('Note (optional)')).toHaveValue('Long run')
    // Its own save is still out, so it is still held open.
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Edit entry' })).toBeInTheDocument()
    await act(async () => settle[1]!({ data: { id: 'e1' } }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('a delete with no clear answer leaves another entry’s dialog and text be', async () => {
    const user = userEvent.setup()
    let failDelete: (error: Error) => void = () => undefined
    deleteMock.mockReturnValue(new Promise((_resolve, reject) => (failDelete = reject)))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Edit 11.18 mi on Feb 14, 2027' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit entry' }))
    await user.type(dialog.getByLabelText('Note (optional)'), 'Long run')
    await act(async () => failDelete(new TypeError('Failed to fetch')))
    expect(dialog.getByLabelText('Note (optional)')).toHaveValue('Long run')
  })

  it('holds the edit dialog open while a save is pending, so a late refusal is shown', async () => {
    const user = userEvent.setup()
    let settle: (result: unknown) => void = () => undefined
    updateMock.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve
      }),
    )
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Edit 6.21 mi on Feb 16, 2027' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit entry' })
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Edit entry' })).toBeInTheDocument()
    settle({ error: 'Entry not found' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Entry not found')
    // Once the save has settled, Escape closes it again.
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it.each(['dark', 'light'])('has no axe violations (%s)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(
      <EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={80} />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it.each(['dark', 'light'])(
    'has no axe violations with the edit dialog open (%s)',
    async (theme) => {
      document.documentElement.className = theme
      const user = userEvent.setup()
      render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
      await user.click(screen.getByRole('button', { name: 'Edit 6.21 mi on Feb 16, 2027' }))
      expect(await axe(await screen.findByRole('dialog'))).toHaveNoViolations()
    },
  )
})

describe('EntryList icon tooltips', () => {
  it.each(['Edit', 'Delete'])('says "%s" on keyboard focus', (verb) => {
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const button = screen.getByRole('button', { name: `${verb} 6.21 mi on Feb 16, 2027` })
    act(() => button.focus())
    expect(screen.getByRole('tooltip').textContent).toBe(verb)
  })
})

describe('EntryList — after a delete', () => {
  async function remove(entry: EntryView): Promise<(left: readonly EntryView[]) => void> {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: { id: entry.id } })
    const list = (entries: readonly EntryView[]): React.JSX.Element => (
      <>
        <h2 tabIndex={-1}>Distance</h2>
        <EntryList measure={MEASURE} today={TODAY} entries={entries} totalEntries={2} />
      </>
    )
    const view = render(list(ENTRIES))
    await user.click(
      screen.getByRole('button', { name: `Delete ${entry.amount} on ${entry.dateLabel}` }),
    )
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    return (left) => view.rerender(list(left))
  }

  it.each([0, 1])('moves focus to the neighbor of entry %i and says so', async (index) => {
    const rerender = await remove(ENTRIES[index]!)

    rerender([ENTRIES[1 - index]!])

    expect(screen.getByRole('button', { name: /^Edit / })).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent('Entry deleted.')
  })

  it('moves focus to the empty list and keeps the announcement', async () => {
    const rerender = await remove(ENTRIES[0]!)

    rerender([])

    expect(document.activeElement).toContainElement(screen.getByText('No entries yet.'))
    expect(screen.getByRole('status')).toHaveTextContent('Entry deleted.')
  })
})

describe('EntryList — a second delete', () => {
  it('is announced again', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: {} })
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    const remove = async (): Promise<Element | null> => {
      await user.click(screen.getAllByRole('button', { name: /^Delete / })[0]!)
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Entry deleted.'))
      return screen.getByRole('status').firstElementChild
    }

    const first = await remove()
    const second = await remove()

    // A new node: a live region says nothing for text that stays as it was.
    expect(second).not.toBe(first)
  })
})

describe('EntryList — scrolling after a pointer delete', () => {
  it('does not move the page', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: {} })
    const list = (entries: readonly EntryView[]): React.JSX.Element => (
      <EntryList measure={MEASURE} today={TODAY} entries={entries} totalEntries={2} />
    )
    const view = render(list(ENTRIES))
    await user.click(screen.getAllByRole('button', { name: /^Delete / })[0]!)
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')

    view.rerender(list([]))

    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    focus.mockRestore()
  })
})
