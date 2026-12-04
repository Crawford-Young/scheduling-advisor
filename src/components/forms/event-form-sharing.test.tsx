import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'

// cybond-specs#8: the "Shared" eye toggles beside location, description and
// every detail block. Written from the spec: toggle buttons with aria-pressed,
// named "Share <thing>"; create seeds from shareDetailsByDefault, edit from the
// row; aria-disabled with one hint while the event is Busy or Private.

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

const HINT = 'Details are only shared on Public or Friends events'
const TIMED = {
  title: 'Standup',
  startAt: '2025-06-15T09:00:00.000Z',
  endAt: '2025-06-15T10:00:00.000Z',
}
const PLAN = {
  routes: [
    {
      id: 'r',
      name: 'Main',
      items: [{ id: 'a', name: 'Squat', dose: { kind: 'duration', minutes: 1 }, cues: [] }],
    },
  ],
}
const SEEDED: DetailBlock[] = [
  { id: 'n1', kind: 'note', text: 'Room 4', shared: true },
  { id: 'l1', kind: 'link', label: 'Call', url: 'https://meet.example.com', shared: false },
  { id: 'e1', kind: 'exercise', plan: PLAN, shared: false } as DetailBlock,
]

function makeProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return { open: true, onOpenChange: vi.fn(), onSubmit: vi.fn(), ...overrides }
}

function toggle(name: string): HTMLElement {
  return screen.getByRole('button', { name })
}

async function submit(
  user: ReturnType<typeof userEvent.setup>,
  onSubmit: ReturnType<typeof vi.fn>,
): Promise<EventFormValues> {
  await user.click(screen.getByRole('button', { name: /save/i }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  return onSubmit.mock.calls[0]![0] as EventFormValues
}

async function chooseVisibility(
  user: ReturnType<typeof userEvent.setup>,
  option: string,
): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: 'Visibility' }))
  await user.click(within(await screen.findByRole('listbox')).getByText(option))
}

describe('Shared toggles — create mode', () => {
  it('location and description start hidden without shareDetailsByDefault', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          defaultVisibility: 'friends',
          initialValues: TIMED,
        })}
      />,
    )
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'false')
    expect(toggle('Share description')).toHaveAttribute('aria-pressed', 'false')
    const payload = await submit(user, onSubmit)
    expect(payload.locationVisible).toBe(false)
    expect(payload.descriptionVisible).toBe(false)
  })

  it('shareDetailsByDefault seeds location, description and new blocks shared', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          defaultVisibility: 'friends',
          shareDetailsByDefault: true,
          initialValues: TIMED,
        })}
      />,
    )
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Share description')).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    expect(toggle('Share Note 1')).toHaveAttribute('aria-pressed', 'true')
    await user.type(screen.getByRole('textbox', { name: 'Note 1 text' }), 'Bring water')
    const payload = await submit(user, onSubmit)
    expect(payload.locationVisible).toBe(true)
    expect(payload.descriptionVisible).toBe(true)
    expect(payload.details).toEqual([
      expect.objectContaining({ kind: 'note', text: 'Bring water', shared: true }),
    ])
  })

  it('a template seeds every block from shareDetailsByDefault', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          defaultVisibility: 'public',
          shareDetailsByDefault: true,
          initialValues: TIMED,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Meeting' }))
    expect(toggle('Share Checklist 1')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Share Link 1')).toHaveAttribute('aria-pressed', 'true')
  })

  it('new blocks start hidden without the pref, and a click shares one', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          defaultVisibility: 'public',
          initialValues: TIMED,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    expect(toggle('Share Note 1')).toHaveAttribute('aria-pressed', 'false')
    await user.click(toggle('Share Note 2'))
    expect(toggle('Share Note 2')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Share Note 1')).toHaveAttribute('aria-pressed', 'false')
    await user.type(screen.getByRole('textbox', { name: 'Note 1 text' }), 'One')
    await user.type(screen.getByRole('textbox', { name: 'Note 2 text' }), 'Two')
    await user.click(toggle('Share location'))
    const payload = await submit(user, onSubmit)
    expect(payload.locationVisible).toBe(true)
    expect(payload.descriptionVisible).toBe(false)
    expect(payload.details!.map((b) => [b.kind === 'note' && b.text, b.shared])).toEqual([
      ['One', false],
      ['Two', true],
    ])
  })

  it('a series create (Repeat on) carries the flags too', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          defaultVisibility: 'friends',
          initialValues: { ...TIMED, recurrence: { freq: 'daily' } },
        })}
      />,
    )
    await user.click(toggle('Share description'))
    const payload = await submit(user, onSubmit)
    expect(payload.recurrence).toEqual({ freq: 'daily' })
    expect(payload.locationVisible).toBe(false)
    expect(payload.descriptionVisible).toBe(true)
  })
})

describe('Shared toggles — edit mode', () => {
  it('seeds from the persisted row, not the shareDetailsByDefault prop', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          shareDetailsByDefault: true,
          initialValues: {
            ...TIMED,
            visibility: 'friends',
            locationVisible: false,
            descriptionVisible: true,
            details: SEEDED,
          },
        })}
      />,
    )
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'false')
    expect(toggle('Share description')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Share Note 1')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Share Link 1')).toHaveAttribute('aria-pressed', 'false')
    expect(toggle('Share Exercise plan')).toHaveAttribute('aria-pressed', 'false')
    const payload = await submit(user, onSubmit)
    expect(payload.locationVisible).toBe(false)
    expect(payload.descriptionVisible).toBe(true)
    // Untouched blocks: the details-only-when-changed rule still holds.
    expect(payload).not.toHaveProperty('details')
  })

  it('an edit seeded without flags (row not loaded yet) falls back to the pref', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'edit',
          shareDetailsByDefault: true,
          initialValues: { ...TIMED, visibility: 'public' },
        })}
      />,
    )
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Share description')).toHaveAttribute('aria-pressed', 'true')
  })

  it('a shared flip on a block counts as a details change', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          initialValues: { ...TIMED, visibility: 'public', details: SEEDED },
        })}
      />,
    )
    await user.click(toggle('Share Exercise plan'))
    expect(toggle('Share Exercise plan')).toHaveAttribute('aria-pressed', 'true')
    const payload = await submit(user, onSubmit)
    expect(payload.details).toEqual([SEEDED[0], SEEDED[1], { ...SEEDED[2], shared: true }])
  })

  it('flipping a block back to its stored value sends no details key', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          initialValues: { ...TIMED, visibility: 'public', details: SEEDED },
        })}
      />,
    )
    await user.click(toggle('Share Note 1'))
    await user.click(toggle('Share Note 1'))
    const payload = await submit(user, onSubmit)
    expect(payload).not.toHaveProperty('details')
  })

  it('a series edit (Repeat + tracking shown) carries the flags', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          showTracking: true,
          initialValues: {
            ...TIMED,
            visibility: 'friends',
            recurrence: { freq: 'weekly', weekdays: [1] },
            locationVisible: true,
            descriptionVisible: false,
          },
        })}
      />,
    )
    await user.click(toggle('Share location'))
    const payload = await submit(user, onSubmit)
    expect(payload.recurrence).toEqual({ freq: 'weekly', weekdays: [1] })
    expect(payload.locationVisible).toBe(false)
    expect(payload.descriptionVisible).toBe(false)
  })
})

describe('Shared toggles — Busy and Private events', () => {
  it.each([
    ['private', 'private'],
    ['busy', 'busy'],
  ] as const)(
    'while %s, every toggle is aria-disabled (not disabled) and shares one hint',
    (_, visibility) => {
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'edit',
            initialValues: { ...TIMED, visibility, details: SEEDED },
          })}
        />,
      )
      expect(screen.getAllByText(HINT)).toHaveLength(1)
      const hintId = screen.getByText(HINT).id
      expect(hintId).not.toBe('')
      for (const name of [
        'Share location',
        'Share description',
        'Share Note 1',
        'Share Link 1',
        'Share Exercise plan',
      ]) {
        const button = toggle(name)
        expect(button).toHaveAttribute('aria-disabled', 'true')
        expect(button).not.toBeDisabled()
        expect(button).toHaveAttribute('aria-describedby', hintId)
      }
    },
  )

  it('a click while disabled changes nothing, and the kept values still submit', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          initialValues: {
            ...TIMED,
            visibility: 'busy',
            locationVisible: true,
            descriptionVisible: false,
            details: SEEDED,
          },
        })}
      />,
    )
    await user.click(toggle('Share location'))
    await user.click(toggle('Share Note 1'))
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Share Note 1')).toHaveAttribute('aria-pressed', 'true')
    const payload = await submit(user, onSubmit)
    expect(payload.locationVisible).toBe(true)
    expect(payload.descriptionVisible).toBe(false)
    expect(payload).not.toHaveProperty('details')
  })

  it('switching to Friends enables the toggles and drops the hint; values were kept', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          shareDetailsByDefault: true,
          initialValues: TIMED,
        })}
      />,
    )
    expect(toggle('Share location')).toHaveAttribute('aria-disabled', 'true')
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'true')
    await chooseVisibility(user, 'Friends')
    expect(screen.queryByText(HINT)).not.toBeInTheDocument()
    expect(toggle('Share location')).toHaveAttribute('aria-disabled', 'false')
    expect(toggle('Share location')).not.toHaveAttribute('aria-describedby')
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'true')
    await user.click(toggle('Share location'))
    expect(toggle('Share location')).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('Shared toggles accessibility', () => {
  const THEMES = ['dark', 'light'] as const
  // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
  const DIALOG_AXE_OPTIONS = { rules: { 'aria-hidden-focus': { enabled: false } } }

  it.each(['public', 'busy'] as const)(
    'has no violations in either theme while %s',
    async (visibility) => {
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'edit',
            initialValues: {
              ...TIMED,
              visibility,
              locationVisible: true,
              descriptionVisible: false,
              details: SEEDED,
            },
          })}
        />,
      )
      for (const theme of THEMES) {
        document.documentElement.className = theme
        expect(await axe(document.body, DIALOG_AXE_OPTIONS)).toHaveNoViolations()
      }
    },
  )
})
