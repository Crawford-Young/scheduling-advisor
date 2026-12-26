import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { HIT_AREA_44_CLASS } from '@/lib/hit-area'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// "Keep private": on a moved session still at the import default, the edit
// dialog lets the person choose the level the session already has.

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

const NAME = 'Keep private'
// Off for Radix's focus-guard sentinels only, as details-a11y.test.tsx says.
const DIALOG_AXE_OPTIONS = { rules: { 'aria-hidden-focus': { enabled: false } } }
const TIMED = {
  title: 'Swim',
  startAt: '2027-01-19T16:00:00.000Z',
  endAt: '2027-01-19T17:00:00.000Z',
  visibility: 'private',
} as const

function makeProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
    mode: 'edit',
    initialValues: TIMED,
    offerKeepPrivate: true,
    ...overrides,
  }
}

const control = (): HTMLElement => screen.getByRole('button', { name: NAME })

async function saved(props: EventFormDialogProps): Promise<EventFormValues> {
  await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
  const onSubmit = vi.mocked(props.onSubmit)
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  return onSubmit.mock.lastCall![0]
}

async function pickVisibility(option: string): Promise<void> {
  const user = userEvent.setup()
  await user.click(screen.getByRole('combobox', { name: 'Visibility' }))
  await user.click(await screen.findByRole('option', { name: option }))
}

describe('EventFormDialog: Keep private', () => {
  it('is an unpressed toggle button beside the Visibility select', () => {
    render(<EventFormDialog {...makeProps()} />)

    expect(control()).toHaveAttribute('aria-pressed', 'false')
    expect(control()).toHaveAttribute('type', 'button')
  })

  it('has a 44 px hit area', () => {
    render(<EventFormDialog {...makeProps()} />)

    expect(control()).toHaveClass(...HIT_AREA_44_CLASS.split(' '))
  })

  it.each([{ offerKeepPrivate: false }, { offerKeepPrivate: undefined }])(
    'is absent for %j',
    (props) => {
      render(<EventFormDialog {...makeProps(props)} />)

      expect(screen.queryByRole('button', { name: NAME })).not.toBeInTheDocument()
    },
  )

  it('sends nothing about it when left alone', async () => {
    const props = makeProps()
    render(<EventFormDialog {...props} />)

    expect(await saved(props)).not.toHaveProperty('keepPrivate')
  })

  it('is pressed from the keyboard, and the save says so', async () => {
    const user = userEvent.setup()
    const props = makeProps()
    render(<EventFormDialog {...props} />)

    control().focus()
    await user.keyboard(' ')
    expect(control()).toHaveAttribute('aria-pressed', 'true')

    expect(await saved(props)).toMatchObject({ visibility: 'private', keepPrivate: true })
  })

  it('unpresses again', async () => {
    const user = userEvent.setup()
    const props = makeProps()
    render(<EventFormDialog {...props} />)

    await user.click(control())
    await user.click(control())

    expect(control()).toHaveAttribute('aria-pressed', 'false')
    expect(await saved(props)).not.toHaveProperty('keepPrivate')
  })

  it('goes when another level is picked, and the save sends that level alone', async () => {
    const user = userEvent.setup()
    const props = makeProps()
    render(<EventFormDialog {...props} />)

    await user.click(control())
    await pickVisibility('Friends')

    expect(screen.queryByRole('button', { name: NAME })).not.toBeInTheDocument()
    const values = await saved(props)
    expect(values.visibility).toBe('friends')
    expect(values).not.toHaveProperty('keepPrivate')
  })

  it('opens pressed on a draft that had it pressed', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { ...TIMED, keepPrivate: true } })} />)

    expect(control()).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps a pressed draft offered when the offer is gone', async () => {
    const props = makeProps({
      offerKeepPrivate: false,
      initialValues: { ...TIMED, keepPrivate: true },
    })
    render(<EventFormDialog {...props} />)

    expect(control()).toHaveAttribute('aria-pressed', 'true')
    expect(await saved(props)).toMatchObject({ visibility: 'private', keepPrivate: true })
  })

  it('says in one line what pressing does, as the control description', () => {
    render(<EventFormDialog {...makeProps()} />)

    expect(control()).toHaveAccessibleDescription(
      'Keep private holds this session private when the series changes.',
    )
  })

  it('counts a press as a change the browser Back would lose', async () => {
    const user = userEvent.setup()
    const props = makeProps()
    render(<EventFormDialog {...props} />)
    await user.click(control())

    act(() => window.history.back())

    expect(
      await screen.findByRole('alertdialog', { name: 'Discard your changes?' }),
    ).toBeInTheDocument()
    expect(props.onOpenChange).not.toHaveBeenCalled()
  })

  it.each([
    { theme: 'light', pressed: false },
    { theme: 'light', pressed: true },
    { theme: 'dark', pressed: false },
    { theme: 'dark', pressed: true },
  ])('has no axe violations ($theme, pressed: $pressed)', async ({ theme, pressed }) => {
    document.documentElement.className = theme
    const { baseElement } = render(<EventFormDialog {...makeProps()} />)
    if (pressed) await userEvent.setup().click(control())

    expect((await axe(baseElement, DIALOG_AXE_OPTIONS)).violations).toEqual([])
  })
})
