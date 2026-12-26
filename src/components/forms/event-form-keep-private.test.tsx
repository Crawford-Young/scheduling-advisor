import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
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

  it.each(['light', 'dark'])('has no axe violations in the %s theme', async (theme) => {
    document.documentElement.className = theme
    const { baseElement } = render(<EventFormDialog {...makeProps()} />)

    expect((await axe(baseElement, DIALOG_AXE_OPTIONS)).violations).toEqual([])
  })
})
