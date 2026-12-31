import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogDescription, DialogTitle, toast, Toaster } from '@/lib/ui'
import { NoticeLayer } from './notice-layer'

// The real dialog and the real notices: a press on a notice is outside the dialog.
const NOTICE = 'You are signed out.'
const BUTTON = 'Sign in again'

async function openBoth(onPress: () => void = vi.fn()): Promise<() => void> {
  const onOpenChange = vi.fn()
  render(
    <>
      <button type="button">Elsewhere</button>
      <Dialog defaultOpen onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Add event</DialogTitle>
          <DialogDescription>Fill it in.</DialogDescription>
          <input aria-label="Title" />
        </DialogContent>
      </Dialog>
      <NoticeLayer>
        <Toaster />
      </NoticeLayer>
    </>,
  )
  act(() => {
    toast.error(NOTICE, { duration: Infinity, action: { label: BUTTON, onClick: onPress } })
  })
  await screen.findByText(NOTICE)
  // Radix starts listening for presses a tick after the dialog opens.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  return onOpenChange
}

function press(target: Element, pointerType: 'mouse' | 'touch'): void {
  fireEvent.pointerDown(target, { pointerType, button: 0 })
  fireEvent.pointerUp(target, { pointerType, button: 0 })
  fireEvent.click(target)
}

afterEach(() => {
  act(() => {
    toast.dismiss()
  })
})

describe('NoticeLayer', () => {
  it.each(['mouse', 'touch'] as const)(
    'runs a notice button over an open dialog and keeps the dialog (%s)',
    async (pointerType) => {
      const onPress = vi.fn()
      const onOpenChange = await openBoth(onPress)
      await userEvent
        .setup({ pointerEventsCheck: 0 })
        .type(screen.getByLabelText('Title'), 'Long title')

      press(screen.getByText(BUTTON), pointerType)

      expect(onPress).toHaveBeenCalledOnce()
      expect(onOpenChange).not.toHaveBeenCalled()
      expect(screen.getByLabelText('Title')).toHaveValue('Long title')
    },
  )

  it('keeps the dialog when the words of a notice are pressed', async () => {
    const onOpenChange = await openBoth()
    press(screen.getByText(NOTICE), 'mouse')
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  // Sonner ignores a swipe while text is selected, and a dialog opens with its first field selected.
  it('leaves the focus in the field, with nothing selected, so a notice can be swiped', async () => {
    await openBoth()
    const field = screen.getByLabelText<HTMLInputElement>('Title')
    fireEvent.change(field, { target: { value: 'Long title' } })
    field.focus()
    field.select()
    const words = screen.getByText(NOTICE)

    fireEvent.pointerDown(words, { button: 0 })
    expect([field.selectionStart, field.selectionEnd]).toEqual([10, 10])
    // False: the browser is told not to move the focus.
    expect(fireEvent.mouseDown(words)).toBe(false)
    expect(field).toHaveFocus()
  })

  it.each([
    ['a button', <button key="b" type="button" aria-label="Held" />],
    ['a field with no text selection', <input key="n" type="number" aria-label="Held" />],
  ])('takes a press while the focus is on %s', async (_, held) => {
    render(
      <>
        {held}
        <NoticeLayer>
          <p>notice</p>
        </NoticeLayer>
      </>,
    )
    document.body.style.pointerEvents = 'none'
    screen.getByLabelText('Held').focus()
    fireEvent.pointerDown(screen.getByText('notice'))
    expect(screen.getByLabelText('Held')).toHaveFocus()
    document.body.style.pointerEvents = ''
  })

  it('leaves a press alone while no dialog is open', () => {
    render(
      <>
        <input aria-label="Search" defaultValue="gym" />
        <NoticeLayer>
          <p>notice</p>
        </NoticeLayer>
      </>,
    )
    const field = screen.getByLabelText<HTMLInputElement>('Search')
    field.focus()
    field.select()
    fireEvent.pointerDown(screen.getByText('notice'))
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 3])
    expect(fireEvent.mouseDown(screen.getByText('notice'))).toBe(true)
  })

  it('leaves a press anywhere else to close the dialog', async () => {
    const onOpenChange = await openBoth()
    press(screen.getByText('Elsewhere'), 'mouse')
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('takes presses on a drawn notice only: the layer itself has no box', () => {
    render(
      <NoticeLayer>
        <p>notice</p>
      </NoticeLayer>,
    )
    expect(screen.getByText('notice').parentElement).toHaveClass(
      'contents',
      '[&_[data-sonner-toast]]:pointer-events-auto',
    )
  })
})
