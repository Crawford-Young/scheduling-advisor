import { render, screen, waitFor, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import type { EntryView } from '@/lib/goals/view'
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
  updateMeasureEntry: (input: unknown) => updateMock(input),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (message: string) => toastErrorMock(message) },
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

  it('keeps the entry and says so when the delete fails', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ error: 'Entry not found' })
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not delete the entry. Try again.'),
    )
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows the error and leaves no rejection when the delete call throws', async () => {
    const user = userEvent.setup()
    deleteMock.mockRejectedValue(new Error('network'))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not delete the entry. Try again.'),
    )
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says the app was updated instead of "Try again" when the tab runs an older build (cybond-specs#49)', async () => {
    const user = userEvent.setup()
    deleteMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE))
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

  it('edits an entry in a dialog through updateMeasureEntry, then closes and refreshes', async () => {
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
    expect(updateMock).toHaveBeenCalledWith({
      id: 'e1',
      measureId: MEASURE_ID,
      value: 18,
      unit: 'km',
      date: '2027-02-14',
      note: 'Long run',
    })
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
    settle({ error: 'Entry not found' })
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(remove).toHaveFocus()
  })

  it('sends one delete when a second is confirmed while the first is pending', async () => {
    const user = userEvent.setup()
    let settle: (result: unknown) => void = () => undefined
    deleteMock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
    render(<EntryList measure={MEASURE} today={TODAY} entries={ENTRIES} totalEntries={2} />)
    for (const name of ['Delete 11.18 mi on Feb 14, 2027', 'Delete 6.21 mi on Feb 16, 2027']) {
      await user.click(screen.getByRole('button', { name }))
      await user.click(await screen.findByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    }
    expect(deleteMock).toHaveBeenCalledTimes(1)
    expect(deleteMock).toHaveBeenCalledWith({ id: 'e1' })
    settle({ data: { id: 'e1' } })
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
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
