import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import type { EntryView } from '@/lib/goals/view'
import { EntryList } from './entry-list'

const refreshMock = vi.hoisted(() => vi.fn())
const deleteMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }))
vi.mock('@/server/actions/measures', () => ({
  deleteMeasureEntry: (input: unknown) => deleteMock(input),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (message: string) => toastErrorMock(message) },
}))

const ENTRIES: readonly EntryView[] = [
  { id: 'e2', dateLabel: 'Feb 16, 2027', amount: '6.21 mi', note: 'Hills' },
  { id: 'e1', dateLabel: 'Feb 14, 2027', amount: '11.18 mi', note: null },
]

beforeEach(() => {
  refreshMock.mockReset()
  deleteMock.mockReset()
  toastErrorMock.mockReset()
})

describe('EntryList', () => {
  it('lists each entry with its date, amount and note', () => {
    render(<EntryList measureName="Distance" entries={ENTRIES} totalEntries={2} />)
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

  it('says how many it shows when the log is longer', () => {
    render(<EntryList measureName="Distance" entries={ENTRIES} totalEntries={80} />)
    expect(screen.getByText('Showing the newest 2 of 80 entries.')).toBeInTheDocument()
  })

  it('says so when there are no entries', () => {
    render(<EntryList measureName="Distance" entries={[]} totalEntries={0} />)
    expect(screen.getByText('No entries yet.')).toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('deletes an entry only after confirming, then refreshes', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: { id: 'e1' } })
    render(<EntryList measureName="Distance" entries={ENTRIES} totalEntries={2} />)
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
    render(<EntryList measureName="Distance" entries={ENTRIES} totalEntries={2} />)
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
    render(<EntryList measureName="Distance" entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not delete the entry. Try again.'),
    )
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('cancelling leaves the entry alone', async () => {
    const user = userEvent.setup()
    render(<EntryList measureName="Distance" entries={ENTRIES} totalEntries={2} />)
    await user.click(screen.getByRole('button', { name: 'Delete 6.21 mi on Feb 16, 2027' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it.each(['dark', 'light'])('has no axe violations (%s)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(
      <EntryList measureName="Distance" entries={ENTRIES} totalEntries={80} />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
