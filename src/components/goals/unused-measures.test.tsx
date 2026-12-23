import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { UnusedMeasures } from './unused-measures'

const refreshMock = vi.hoisted(() => vi.fn())
const deleteMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/measures', () => ({
  deleteMeasure: (input: unknown) => deleteMock(input),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (message: string) => toastErrorMock(message) },
}))

const MEASURES = [
  { id: 'm1', name: 'Old weight' },
  { id: 'm2', name: 'Pages read' },
] as const
const THIRD = { id: 'm3', name: 'Swim distance' } as const
const IN_USE = 'This measure has entries or a goal uses it, so it cannot be deleted.'
const DELETE_ERROR = 'Could not delete the measure. Try again.'

beforeEach(() => {
  refreshMock.mockReset()
  deleteMock.mockReset()
  toastErrorMock.mockReset()
})

async function confirmDelete(name: string): Promise<void> {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: `Delete ${name}` }))
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete this measure?' })
  await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
}

async function dialogClosed(): Promise<void> {
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
}

/** happy-dom animates nothing: a changed animation name makes Radix keep a closing dialog mounted. */
function holdExitAnimation(): void {
  const real = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = real(element, pseudo)
    if (element.getAttribute('data-state') !== 'closed') return style
    return new Proxy(style, {
      get: (target, key) => {
        if (key === 'animationName') return 'exit'
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('UnusedMeasures', () => {
  it('lists each measure under a heading that says why it is there', () => {
    render(<UnusedMeasures measures={MEASURES} />)
    const section = screen.getByRole('region', { name: 'Unused measures' })
    expect(section).toHaveTextContent('No goal uses these and they have no entries')
    expect(
      within(screen.getByRole('list', { name: 'Unused measures' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Old weight', 'Pages read'])
  })

  it('deletes a measure only after confirming, then refreshes', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: { id: 'm2' } })
    render(<UnusedMeasures measures={MEASURES} />)
    await user.click(screen.getByRole('button', { name: 'Delete Pages read' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this measure?' })
    expect(dialog).toHaveClass(...DIALOG_GUTTER_CLASS.split(' '))
    expect(dialog).toHaveTextContent('Pages read')
    expect(deleteMock).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(deleteMock).toHaveBeenCalledWith({ id: 'm2' })
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('says why a measure put to use meanwhile is refused, and refreshes the list', async () => {
    deleteMock.mockResolvedValue({ error: IN_USE })
    render(<UnusedMeasures measures={MEASURES} />)
    await confirmDelete('Old weight')
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(IN_USE))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  it('shows the error and leaves no rejection when the delete call throws', async () => {
    deleteMock.mockRejectedValue(new Error('network'))
    render(<UnusedMeasures measures={MEASURES} />)
    await confirmDelete('Old weight')
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(DELETE_ERROR))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says the app was updated instead of "Try again" when the tab runs an older build', async () => {
    deleteMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    render(<UnusedMeasures measures={MEASURES} />)
    await confirmDelete('Old weight')
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE))
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
  })

  it('cancelling deletes nothing and returns focus to the row button', async () => {
    const user = userEvent.setup()
    render(<UnusedMeasures measures={MEASURES} />)
    const remove = screen.getByRole('button', { name: 'Delete Old weight' })
    await user.click(remove)
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(remove).toHaveFocus()
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('sends one delete when the same measure is confirmed twice', async () => {
    let settle: (result: unknown) => void = () => undefined
    deleteMock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
    render(<UnusedMeasures measures={MEASURES} />)
    for (let confirm = 0; confirm < 2; confirm += 1) {
      await confirmDelete('Old weight')
      await dialogClosed()
    }
    expect(deleteMock).toHaveBeenCalledTimes(1)
    settle({ data: { id: 'm1' } })
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  it('deletes another measure confirmed while the first is pending', async () => {
    deleteMock.mockReturnValue(new Promise(() => undefined))
    render(<UnusedMeasures measures={MEASURES} />)
    for (const { name } of MEASURES) {
      await confirmDelete(name)
      await dialogClosed()
    }
    expect(deleteMock.mock.calls).toEqual([[{ id: 'm1' }], [{ id: 'm2' }]])
  })

  it.each([
    ['refused', () => Promise.resolve({ error: 'Failed to delete measure' })],
    ['lost', () => Promise.reject(new Error('network'))],
  ])('a %s delete can be tried again', async (_, answer) => {
    deleteMock.mockImplementationOnce(answer).mockResolvedValue({ data: { id: 'm1' } })
    render(<UnusedMeasures measures={MEASURES} />)
    await confirmDelete('Old weight')
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    await dialogClosed()
    await confirmDelete('Old weight')
    await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(2))
  })

  it.each([
    ['the next row', 'Old weight', [THIRD, MEASURES[1]], 'Delete Swim distance'],
    [
      'the previous row after the last one',
      'Pages read',
      [MEASURES[0], THIRD],
      'Delete Swim distance',
    ],
  ])('moves focus to %s and says what went', async (_, name, rest, focused) => {
    deleteMock.mockResolvedValue({ data: { id: 'gone' } })
    const { rerender } = render(<UnusedMeasures measures={[MEASURES[0], THIRD, MEASURES[1]]} />)
    await confirmDelete(name)
    await dialogClosed()
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    rerender(<UnusedMeasures measures={rest} />)
    expect(screen.getByRole('button', { name: focused })).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent(`Deleted ${name}`)
  })

  it('keeps the section to hold focus once its last measure is gone', async () => {
    deleteMock.mockResolvedValue({ data: { id: 'm1' } })
    const { rerender } = render(<UnusedMeasures measures={[MEASURES[0]]} />)
    await confirmDelete('Old weight')
    await dialogClosed()
    rerender(<UnusedMeasures measures={[]} />)
    expect(screen.getByText('No unused measures left.')).toHaveFocus()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('moves focus on as the dialog closes when the row went while it was open', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: { id: 'm1' } })
    const { rerender } = render(<UnusedMeasures measures={MEASURES} />)
    await confirmDelete('Old weight')
    await dialogClosed()
    await user.click(screen.getByRole('button', { name: 'Delete Old weight' }))
    const cancel = await screen.findByRole('button', { name: 'Cancel' })
    rerender(<UnusedMeasures measures={[MEASURES[1]]} />)
    expect(cancel).toHaveFocus()
    await user.click(cancel)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete Pages read' })).toHaveFocus(),
    )
  })

  it('finds the row again after a refresh handed over new objects while its dialog was open', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: { id: 'm1' } })
    const { rerender } = render(<UnusedMeasures measures={[...MEASURES, THIRD]} />)
    await user.click(screen.getByRole('button', { name: 'Delete Old weight' }))
    const dialog = await screen.findByRole('alertdialog')
    rerender(<UnusedMeasures measures={[...MEASURES, THIRD].map((m) => ({ ...m }))} />)
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await dialogClosed()
    rerender(<UnusedMeasures measures={[{ ...MEASURES[1] }, { ...THIRD }]} />)
    expect(screen.getByRole('button', { name: 'Delete Pages read' })).toHaveFocus()
  })

  it('a second click while the dialog animates out does nothing', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ data: { id: 'm1' } })
    render(<UnusedMeasures measures={MEASURES} />)
    await user.click(screen.getByRole('button', { name: 'Delete Old weight' }))
    const dialog = await screen.findByRole('alertdialog')
    const confirm = within(dialog).getByRole('button', { name: 'Delete' })
    holdExitAnimation()
    fireEvent.click(confirm)
    expect(confirm).toBeInTheDocument()
    fireEvent.click(confirm)
    // A throw in the handler would be an unhandled rejection, which fails the run.
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(deleteMock).toHaveBeenCalledTimes(1)
  })

  it('a delete that was lost leaves no claim on focus', async () => {
    deleteMock.mockRejectedValue(new Error('network'))
    const { rerender } = render(<UnusedMeasures measures={MEASURES} />)
    await confirmDelete('Old weight')
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    await dialogClosed()
    screen.getByRole('button', { name: 'Delete Old weight' }).blur()
    rerender(<UnusedMeasures measures={[MEASURES[1]]} />)
    expect(document.body).toHaveFocus()
  })

  it('a lost delete keeps the claim of one confirmed after it', async () => {
    let lose: (error: Error) => void = () => undefined
    deleteMock
      .mockReturnValueOnce(new Promise((_, reject) => (lose = reject)))
      .mockResolvedValue({ data: { id: 'm2' } })
    const { rerender } = render(<UnusedMeasures measures={MEASURES} />)
    for (const { name } of MEASURES) {
      await confirmDelete(name)
      await dialogClosed()
    }
    lose(new Error('network'))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    rerender(<UnusedMeasures measures={[MEASURES[0]]} />)
    expect(screen.getByRole('button', { name: 'Delete Old weight' })).toHaveFocus()
  })

  it('lands on the first row when the measure left the list before it was confirmed', async () => {
    const user = userEvent.setup()
    deleteMock.mockResolvedValue({ error: 'Measure not found' })
    const { rerender } = render(<UnusedMeasures measures={[...MEASURES, THIRD]} />)
    await user.click(screen.getByRole('button', { name: 'Delete Old weight' }))
    const dialog = await screen.findByRole('alertdialog')
    rerender(<UnusedMeasures measures={[MEASURES[1], THIRD]} />)
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete Pages read' })).toHaveFocus(),
    )
  })

  it('leaves focus alone when it has moved elsewhere meanwhile', async () => {
    deleteMock.mockResolvedValue({ data: { id: 'm1' } })
    const { rerender } = render(<UnusedMeasures measures={[...MEASURES, THIRD]} />)
    await confirmDelete('Old weight')
    await dialogClosed()
    const elsewhere = screen.getByRole('button', { name: 'Delete Swim distance' })
    elsewhere.focus()
    rerender(<UnusedMeasures measures={[MEASURES[1], THIRD]} />)
    expect(elsewhere).toHaveFocus()
    // Nor does a later refresh pull it back in.
    elsewhere.blur()
    rerender(<UnusedMeasures measures={[THIRD]} />)
    expect(document.body).toHaveFocus()
  })

  it('renders nothing when there was never an unused measure', () => {
    const { container } = render(<UnusedMeasures measures={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const user = userEvent.setup()
    const { container } = render(<UnusedMeasures measures={MEASURES} />)
    expect(await axe(container)).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: 'Delete Old weight' }))
    expect(await axe(await screen.findByRole('alertdialog'))).toHaveNoViolations()
  })
})
