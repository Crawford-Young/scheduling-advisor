import { fireEvent, render, screen, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GEAR_SUGGESTIONS, type GearItem, type MyGearView } from '@/lib/gear'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { MyGear } from './my-gear'

const addGear = vi.fn()
const removeGear = vi.fn()

vi.mock('@/server/actions/gear', () => ({
  addGear: (...args: unknown[]) => addGear(...args),
  removeGear: (...args: unknown[]) => removeGear(...args),
}))

const WORKOUT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const STRETCH_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const READ_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CODE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const RUN_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

const BENCH: GearItem = { id: '11111111-1111-4111-8111-111111111111', name: 'Bench' }
const BIKE: GearItem = { id: '22222222-2222-4222-8222-222222222222', name: 'Bike' }
const MAT: GearItem = { id: '33333333-3333-4333-8333-333333333333', name: 'Yoga mat' }
const SAVED_ID = '44444444-4444-4444-8444-444444444444'
const SAVE_ERROR = 'Could not save. Try again.'
const UNSURE_ADD = "We couldn't tell if this was added. Reload to see."
const UNSURE_REMOVE = "We couldn't tell if this was removed. Reload to see."
const UNAVAILABLE = 'That activity no longer takes gear'
const TARGET_CLASSES = ['h-11', 'min-h-11']

type User = ReturnType<typeof userEvent.setup>

interface Owned {
  readonly workout?: readonly GearItem[]
  readonly stretch?: readonly GearItem[]
  readonly read?: readonly GearItem[]
  readonly code?: readonly GearItem[]
  readonly run?: readonly GearItem[]
  readonly other?: readonly GearItem[]
}

/**
 * The view `getMyGear` hands the page: four activities titled as the old groups
 * (so each has its suggestion set) and one, "Morning run", with none.
 */
function gear(owned: Owned = {}): MyGearView {
  return {
    sections: [
      {
        seriesId: WORKOUT_ID,
        title: 'Workout',
        items: owned.workout ?? [],
        suggestions: GEAR_SUGGESTIONS.workout,
      },
      {
        seriesId: STRETCH_ID,
        title: 'Stretch',
        items: owned.stretch ?? [],
        suggestions: GEAR_SUGGESTIONS.stretch,
      },
      {
        seriesId: READ_ID,
        title: 'Read',
        items: owned.read ?? [],
        suggestions: GEAR_SUGGESTIONS.read,
      },
      {
        seriesId: CODE_ID,
        title: 'Code',
        items: owned.code ?? [],
        suggestions: GEAR_SUGGESTIONS.code,
      },
      { seriesId: RUN_ID, title: 'Morning run', items: owned.run ?? [], suggestions: [] },
    ],
    other: owned.other ?? [],
  }
}

const NO_SECTIONS: MyGearView = { sections: [], other: [] }

function section(): HTMLElement {
  return screen.getByRole('region', { name: 'My gear' })
}

/** One activity's (or Other's) part of the section. */
function part(name: string): HTMLElement {
  return screen.getByRole('group', { name })
}

function list(name: string): HTMLElement {
  return screen.getByRole('list', { name })
}

function nameInput(name: string): HTMLElement {
  return screen.getByRole('textbox', { name: `Add to ${name}` })
}

function addButton(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Add to ${name}` })
}

async function typeAndAdd(user: User, name: string, text: string): Promise<void> {
  await user.type(nameInput(name), text)
  await user.click(addButton(name))
}

/** An action call left open until the test settles it. */
function deferred(): {
  readonly settle: (value: unknown) => void
  readonly promise: Promise<unknown>
} {
  let settle: (value: unknown) => void = () => {}
  const promise = new Promise<unknown>((resolve) => {
    settle = resolve
  })
  return { settle, promise }
}

beforeEach(() => {
  addGear
    .mockReset()
    .mockImplementation(async (input: { name: string; seriesId?: string | null }) => ({
      data: { id: SAVED_ID, name: input.name, seriesId: input.seriesId ?? null },
    }))
  removeGear.mockReset().mockImplementation(async (input: { id: string }) => ({
    data: { id: input.id },
  }))
})

describe('MyGear', () => {
  describe('layout', () => {
    it('is a section labelled by its h2, with the privacy line', () => {
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      expect(within(section()).getByRole('heading', { level: 2, name: 'My gear' })).toBeVisible()
      expect(
        within(section()).getByText(
          'Private. Friends never see this. Cy can use it to help you plan.',
        ),
      ).toBeInTheDocument()
    })

    it('shows one h3 per marked activity in the order given, then Other', () => {
      render(<MyGear gear={gear()} />)
      const headings = within(section()).getAllByRole('heading', { level: 3 })
      expect(headings.map((heading) => heading.textContent)).toEqual([
        'Workout',
        'Stretch',
        'Read',
        'Code',
        'Morning run',
        'Other',
      ])
      for (const name of ['Workout', 'Stretch', 'Read', 'Code', 'Morning run', 'Other']) {
        expect(part(name)).toBeInTheDocument()
      }
    })

    it('shows only Other, and says how to get a section, when no activity is marked', () => {
      render(<MyGear gear={{ sections: [], other: [BENCH] }} />)
      const headings = within(section()).getAllByRole('heading', { level: 3 })
      expect(headings.map((heading) => heading.textContent)).toEqual(['Other'])
      expect(within(list('Other')).getByText('Bench')).toBeInTheDocument()
      expect(
        screen.getByText('Turn on "Uses gear" for a habit or series to give it a section here.'),
      ).toBeInTheDocument()
    })

    it('drops the how-to line once an activity is marked', () => {
      render(<MyGear gear={gear()} />)
      expect(screen.queryByText(/Turn on "Uses gear"/)).toBeNull()
    })

    it('puts each owned item in its section with a "Remove <name>" button', () => {
      render(<MyGear gear={gear({ workout: [BENCH], stretch: [MAT] })} />)
      expect(within(list('Workout')).getByText('Bench')).toBeInTheDocument()
      expect(within(list('Workout')).getByRole('button', { name: 'Remove Bench' })).toBeEnabled()
      expect(within(list('Stretch')).getByText('Yoga mat')).toBeInTheDocument()
      expect(
        within(list('Stretch')).getByRole('button', { name: 'Remove Yoga mat' }),
      ).toBeInTheDocument()
      expect(within(list('Workout')).queryByText('Yoga mat')).not.toBeInTheDocument()
    })

    it('lists items under Other', () => {
      render(<MyGear gear={gear({ other: [BIKE] })} />)
      expect(within(list('Other')).getByRole('button', { name: 'Remove Bike' })).toBeEnabled()
    })

    it('offers the suggestions not owned yet, named "Add <name> to <activity>"', () => {
      render(<MyGear gear={gear({ workout: [BENCH], stretch: [MAT] })} />)
      const workout = within(list('Workout'))
      expect(workout.getByRole('button', { name: 'Add dumbbells to Workout' })).toHaveTextContent(
        'Dumbbells',
      )
      expect(workout.getByRole('button', { name: 'Add pull-up bar to Workout' })).toBeEnabled()
      expect(workout.queryByRole('button', { name: 'Add bench to Workout' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Add yoga mat to Stretch' })).toBeNull()
      expect(
        within(list('Stretch')).getByRole('button', { name: 'Add foam roller to Stretch' }),
      ).toBeInTheDocument()
    })

    it('does not offer a suggestion the person lists under another section', () => {
      render(<MyGear gear={gear({ other: [BENCH] })} />)
      expect(screen.queryByRole('button', { name: 'Add bench to Workout' })).toBeNull()
      expect(within(list('Other')).getByText('Bench')).toBeInTheDocument()
    })

    it('offers nothing to an activity whose title has no suggestion set', () => {
      render(<MyGear gear={gear({ run: [BIKE] })} />)
      expect(within(list('Morning run')).getAllByRole('button')).toHaveLength(1)
    })

    it('says "Nothing yet" under a section with no items and no suggestions, in place of an empty list', () => {
      const { unmount } = render(<MyGear gear={gear({ other: [BENCH] })} />)
      expect(within(part('Morning run')).getByText('Nothing yet')).toBeInTheDocument()
      expect(screen.queryByRole('list', { name: 'Morning run' })).toBeNull()
      expect(within(part('Other')).queryByText('Nothing yet')).toBeNull()
      unmount()
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      expect(within(part('Other')).getByText('Nothing yet')).toBeInTheDocument()
      expect(screen.queryByRole('list', { name: 'Other' })).toBeNull()
    })

    it('says what the list is for only while it is empty', () => {
      const { unmount } = render(<MyGear gear={gear()} />)
      expect(screen.getByText('Add the equipment you have.')).toBeInTheDocument()
      unmount()
      render(<MyGear gear={gear({ other: [BENCH] })} />)
      expect(screen.queryByText('Add the equipment you have.')).toBeNull()
    })

    it('gives every section, Other included, its own name field and Add button, and no group select', () => {
      render(<MyGear gear={gear()} />)
      for (const name of ['Workout', 'Stretch', 'Read', 'Code', 'Morning run', 'Other']) {
        expect(within(part(name)).getByRole('textbox', { name: `Add to ${name}` })).toHaveValue('')
        expect(within(part(name)).getByRole('button', { name: `Add to ${name}` })).toHaveAttribute(
          'type',
          'submit',
        )
      }
      expect(screen.queryByRole('combobox')).toBeNull()
    })

    it('keeps what is typed in one section out of the others', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await user.type(nameInput('Workout'), 'Rope')
      expect(nameInput('Other')).toHaveValue('')
      expect(nameInput('Workout')).toHaveValue('Rope')
    })

    // The field cuts nothing off: length is the validation's call, in characters
    // (code points), where a maxLength attribute would count UTF-16 units.
    it('takes a 40-character name whose letters are two UTF-16 units each', async () => {
      const user = userEvent.setup()
      const astral = '\u{10330}'.repeat(40)
      expect(astral).toHaveLength(80)
      render(<MyGear gear={gear()} />)
      await user.click(nameInput('Workout'))
      await user.paste(astral)
      expect(nameInput('Workout')).toHaveValue(astral)
      await user.click(addButton('Workout'))
      expect(addGear).toHaveBeenCalledWith({ name: astral, seriesId: WORKOUT_ID })
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('takes a 40-character name pasted with spaces around it', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await user.click(nameInput('Other'))
      await user.paste(`  ${'a'.repeat(40)}  `)
      await user.click(addButton('Other'))
      expect(addGear).toHaveBeenCalledWith({ name: 'a'.repeat(40), seriesId: null })
    })

    it('refuses a 41-character name with the length message, keeping all of it in the field', async () => {
      const user = userEvent.setup()
      const tooLong = 'a'.repeat(41)
      render(<MyGear gear={gear()} />)
      await user.click(nameInput('Read'))
      await user.paste(tooLong)
      await user.click(addButton('Read'))
      expect(within(part('Read')).getByRole('alert')).toHaveTextContent(
        'Keep it to 40 characters or fewer',
      )
      expect(nameInput('Read')).toHaveValue(tooLong)
      expect(nameInput('Read')).toHaveAttribute('aria-invalid', 'true')
      expect(nameInput('Other')).not.toHaveAttribute('aria-invalid')
      expect(addGear).not.toHaveBeenCalled()
    })

    it('makes every control at least 44px', () => {
      render(<MyGear gear={gear({ workout: [BENCH], stretch: [MAT], other: [BIKE] })} />)
      const controls = [
        ...within(section()).getAllByRole('button'),
        ...within(section()).getAllByRole('textbox'),
      ]
      expect(controls.length).toBeGreaterThan(20)
      for (const control of controls) {
        const classes = control.className.split(/\s+/)
        expect(TARGET_CLASSES.some((name) => classes.includes(name))).toBe(true)
      }
    })

    it('uses no text-opacity modifier for hierarchy', () => {
      const { container } = render(<MyGear gear={gear({ workout: [BENCH], stretch: [MAT] })} />)
      expect(container.innerHTML).not.toMatch(/text-[a-z-]+\/\d/)
    })

    it('keeps an always-present polite status region, empty until something is saved', () => {
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('adding', () => {
    it('adds a suggestion in one tap: the chip shows at once and the offer goes', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add dumbbells to Workout' }))
      expect(addGear).toHaveBeenCalledWith({ name: 'Dumbbells', seriesId: WORKOUT_ID })
      expect(within(list('Workout')).getByText('Dumbbells')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Add dumbbells to Workout' })).toBeNull()
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      call.settle({ data: { id: SAVED_ID, name: 'Dumbbells', seriesId: WORKOUT_ID } })
      expect(await screen.findByText('Added Dumbbells to Workout')).toBe(screen.getByRole('status'))
    })

    it("adds what was typed, cleaned, to that field's activity and clears the field", async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Morning run', '  Running   Vest ')
      expect(addGear).toHaveBeenCalledWith({ name: 'Running Vest', seriesId: RUN_ID })
      expect(within(list('Morning run')).getByText('Running Vest')).toBeInTheDocument()
      expect(nameInput('Morning run')).toHaveValue('')
      expect(await screen.findByText('Added Running Vest to Morning run')).toBeInTheDocument()
    })

    it('adds to Other with no activity', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Other', 'Headlamp')
      expect(addGear).toHaveBeenCalledWith({ name: 'Headlamp', seriesId: null })
      expect(within(list('Other')).getByText('Headlamp')).toBeInTheDocument()
      expect(await screen.findByText('Added Headlamp to Other')).toBeInTheDocument()
    })

    it('submits on Enter', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await user.type(nameInput('Stretch'), 'Strap{Enter}')
      expect(addGear).toHaveBeenCalledWith({ name: 'Strap', seriesId: STRETCH_ID })
    })

    it('removes a just-added item by the id the save returned', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      await screen.findByText('Added Rope to Workout')
      await user.click(screen.getByRole('button', { name: 'Remove Rope' }))
      expect(removeGear).toHaveBeenCalledWith({ id: SAVED_ID })
    })

    it('does not let an item be removed while its save is still open', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      const remove = screen.getByRole('button', { name: 'Remove Rope' })
      expect(remove).toHaveAttribute('aria-disabled', 'true')
      await user.click(remove)
      expect(removeGear).not.toHaveBeenCalled()
      expect(within(list('Workout')).getByText('Rope')).toBeInTheDocument()
      call.settle({ data: { id: SAVED_ID, name: 'Rope', seriesId: WORKOUT_ID } })
      await screen.findByText('Added Rope to Workout')
      expect(screen.getByRole('button', { name: 'Remove Rope' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      )
    })

    it.each([
      ['an empty name', '   ', 'Enter a name'],
      [
        'an angle bracket',
        '<b>',
        "Use letters, numbers, spaces and - ' & + . / ( ), starting with a letter or number",
      ],
    ])('refuses %s with its reason, without a save', async (_label, text, message) => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Code', text)
      expect(within(part('Code')).getByRole('alert')).toHaveTextContent(message)
      expect(addGear).not.toHaveBeenCalled()
      expect(nameInput('Code')).toHaveValue(text)
      expect(nameInput('Code')).toHaveAttribute('aria-invalid', 'true')
      expect(nameInput('Code')).toHaveAccessibleDescription(message)
    })

    it('refuses a name already listed, whatever its case, spacing or section, naming where it is', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      await typeAndAdd(user, 'Other', '  BENCH ')
      expect(within(part('Other')).getByRole('alert')).toHaveTextContent(
        'Already in your gear, under Workout',
      )
      expect(addGear).not.toHaveBeenCalled()
      expect(within(section()).queryByText('BENCH')).toBeNull()
      expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1)
    })

    it('names Other for a duplicate listed there', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear({ other: [BIKE] })} />)
      await typeAndAdd(user, 'Workout', 'bike')
      expect(within(part('Workout')).getByRole('alert')).toHaveTextContent(
        'Already in your gear, under Other',
      )
    })

    it('drops the field error once a later add goes through', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', '<')
      expect(screen.getByRole('alert')).toBeInTheDocument()
      await user.clear(nameInput('Workout'))
      await typeAndAdd(user, 'Workout', 'Rope')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(nameInput('Workout')).not.toHaveAttribute('aria-invalid')
    })

    it.each([
      [
        'Enter pressed twice',
        async (user: User) => user.type(nameInput('Workout'), 'Rope{Enter}{Enter}'),
      ],
      [
        'Add double-clicked',
        async (user: User) => {
          await user.type(nameInput('Workout'), 'Rope')
          await user.dblClick(addButton('Workout'))
        },
      ],
    ])('saves once and raises no field error for %s', async (_label, submitTwice) => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear()} />)
      await submitTwice(user)
      expect(addGear).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(nameInput('Workout')).not.toHaveAttribute('aria-invalid')
      call.settle({ data: { id: SAVED_ID, name: 'Rope', seriesId: WORKOUT_ID } })
      expect(await screen.findByText('Added Rope to Workout')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(nameInput('Workout')).not.toHaveAttribute('aria-invalid')
    })

    it("refuses an empty field in another section while one section's add is open", async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear()} />)
      await user.type(nameInput('Workout'), 'Rope{Enter}')
      await user.type(nameInput('Other'), '{Enter}')
      expect(within(part('Other')).getByRole('alert')).toHaveTextContent('Enter a name')
      call.settle({ data: { id: SAVED_ID, name: 'Rope', seriesId: WORKOUT_ID } })
      await screen.findByText('Added Rope to Workout')
    })

    it('keeps a field error raised while an add was open when that add saves', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear()} />)
      await user.type(nameInput('Workout'), 'Rope{Enter}')
      await user.type(nameInput('Workout'), '  {Enter}')
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a name')
      call.settle({ data: { id: SAVED_ID, name: 'Rope', seriesId: WORKOUT_ID } })
      await screen.findByText('Added Rope to Workout')
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a name')
      expect(nameInput('Workout')).toHaveAttribute('aria-invalid', 'true')
    })

    it('keeps the alert of a later failed save when an earlier add saves', async () => {
      const user = userEvent.setup()
      const first = deferred()
      addGear.mockReturnValueOnce(first.promise)
      addGear.mockResolvedValueOnce({ error: 'Failed to save gear', code: 'failed' })
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add kettlebell to Workout' }))
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      expect(await within(part('Code')).findByRole('alert')).toHaveTextContent(UNSURE_ADD)
      first.settle({ data: { id: SAVED_ID, name: 'Kettlebell', seriesId: WORKOUT_ID } })
      await screen.findByText('Added Kettlebell to Workout')
      expect(screen.getByRole('alert')).toHaveTextContent(UNSURE_ADD)
    })

    it.each([
      ['saved', { data: { id: SAVED_ID, name: 'Desk', seriesId: CODE_ID } }],
      ['failed', { error: 'Failed to save gear', code: 'failed' }],
    ])('refuses an empty field again once the open add has %s', async (_label, answer) => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce(answer)
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      await screen.findByText(/^Added Desk to Code$|^We couldn/)
      await user.type(nameInput('Code'), '{Enter}')
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a name')
      expect(nameInput('Code')).toHaveAttribute('aria-invalid', 'true')
    })

    it.each([
      ['cap', 'You can list up to 50 items'],
      ['invalid', 'Enter a name'],
      ['not_found', UNAVAILABLE],
    ])(
      "shows the action's own message for a %s refusal in that section, takes the chip back and returns the text",
      async (code, error) => {
        const user = userEvent.setup()
        addGear.mockResolvedValueOnce({ error, code })
        render(<MyGear gear={gear()} />)
        await typeAndAdd(user, 'Workout', 'Rope')
        expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(error)
        expect(screen.getByRole('alert')).not.toHaveTextContent(SAVE_ERROR)
        expect(within(list('Workout')).queryByText('Rope')).toBeNull()
        expect(nameInput('Workout')).toHaveValue('Rope')
        expect(screen.getByRole('status')).toBeEmptyDOMElement()
      },
    )

    it("names the section the action's duplicate refusal points at, takes the chip back and returns the text", async () => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({
        error: 'Already in your gear',
        code: 'duplicate',
        series: { id: STRETCH_ID, title: 'Stretch' },
      })
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(
        'Already in your gear, under Stretch',
      )
      expect(within(list('Workout')).queryByText('Rope')).toBeNull()
      expect(nameInput('Workout')).toHaveValue('Rope')
    })

    it('names Other when the duplicate refusal points at no series', async () => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({
        error: 'Already in your gear',
        code: 'duplicate',
        series: null,
      })
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(
        /^Already in your gear, under Other$/,
      )
    })

    it('names a series this view does not show by its own title', async () => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({
        error: 'Already in your gear',
        code: 'duplicate',
        series: { id: SAVED_ID, title: 'Swim' },
      })
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Goggles')
      expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(
        /^Already in your gear, under Swim$/,
      )
    })

    it('takes a suggestion back and offers it again when its activity no longer takes gear', async () => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({ error: UNAVAILABLE, code: 'not_found' })
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      expect(await within(part('Read')).findByRole('alert')).toHaveTextContent(UNAVAILABLE)
      expect(screen.queryByRole('button', { name: 'Remove E-reader' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Add e-reader to Read' })).toBeInTheDocument()
    })

    it.each([
      ['unauthorized', 'Unauthorized'],
      ['rate_limited', 'Too many requests'],
    ])('says only "Could not save" for a %s failure', async (code, error) => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({ error, code })
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
      expect(screen.getByRole('alert')).not.toHaveTextContent(error)
      expect(within(list('Workout')).queryByText('Rope')).toBeNull()
    })

    it('takes a suggestion chip back and offers it again when the save throws', async () => {
      const user = userEvent.setup()
      addGear.mockRejectedValueOnce(new Error('network'))
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add kettlebell to Workout' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(UNSURE_ADD)
      expect(screen.queryByRole('button', { name: 'Remove Kettlebell' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Add kettlebell to Workout' })).toBeInTheDocument()
    })

    it('leaves newer text alone when an earlier typed add fails', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      await user.type(nameInput('Workout'), 'Sled')
      call.settle({ error: 'Failed to save gear', code: 'failed' })
      await screen.findByRole('alert')
      expect(nameInput('Workout')).toHaveValue('Sled')
    })

    it('takes back only its own chip when an earlier add fails after a later one saved', async () => {
      const user = userEvent.setup()
      const first = deferred()
      addGear.mockReturnValueOnce(first.promise)
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      await user.click(screen.getByRole('button', { name: 'Add kettlebell to Workout' }))
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      await screen.findByText('Added Desk to Code')
      first.settle({ error: 'Failed to save gear', code: 'failed' })
      expect(await screen.findByRole('alert')).toHaveTextContent(UNSURE_ADD)
      expect(screen.queryByRole('button', { name: 'Remove Kettlebell' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Remove Desk' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Remove Bench' })).toBeInTheDocument()
    })

    it('clears the alert once a later save starts', async () => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({ error: 'Failed to save gear', code: 'failed' })
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      await screen.findByRole('alert')
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(await screen.findByText('Added Desk to Code')).toBeInTheDocument()
    })
  })

  describe('focus after adding a suggestion', () => {
    it('moves to the next suggestion in the section when activated from the keyboard', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      screen.getByRole('button', { name: 'Add dumbbells to Workout' }).focus()
      await user.keyboard('{Enter}')
      expect(addGear).toHaveBeenCalledWith({ name: 'Dumbbells', seriesId: WORKOUT_ID })
      expect(screen.getByRole('button', { name: 'Add kettlebell to Workout' })).toHaveFocus()
    })

    it('moves to the next suggestion from the middle of a section', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add laptop to Code' }))
      expect(screen.getByRole('button', { name: 'Add second monitor to Code' })).toHaveFocus()
    })

    it('moves to the suggestion before when the last of several goes', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add foam roller to Stretch' }))
      expect(screen.getByRole('button', { name: 'Add yoga mat to Stretch' })).toHaveFocus()
    })

    it("moves to the new item's remove button when the section's last suggestion goes, and stays there once saved", async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear({ stretch: [MAT] })} />)
      await user.click(screen.getByRole('button', { name: 'Add foam roller to Stretch' }))
      expect(screen.getByRole('button', { name: 'Remove Foam roller' })).toHaveFocus()
      call.settle({ data: { id: SAVED_ID, name: 'Foam roller', seriesId: STRETCH_ID } })
      await screen.findByText('Added Foam roller to Stretch')
      expect(screen.getByRole('button', { name: 'Remove Foam roller' })).toHaveFocus()
    })

    it("moves to the new item's remove button when the section had one suggestion and no items", async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      expect(screen.getByRole('button', { name: 'Remove E-reader' })).toHaveFocus()
    })

    it("moves to the section's name field when the focused new item is taken back by a failed save", async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear()} />)
      await user.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      call.settle({ error: 'Failed to save gear', code: 'failed' })
      await screen.findByRole('alert')
      expect(nameInput('Read')).toHaveFocus()
    })

    it('leaves focus where the person has moved it when an earlier save fails', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      await user.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      screen.getByRole('button', { name: 'Remove Bench' }).focus()
      call.settle({ error: 'Failed to save gear', code: 'failed' })
      await screen.findByRole('alert')
      expect(screen.getByRole('button', { name: 'Remove Bench' })).toHaveFocus()
    })
  })

  describe('a tap on a control that does not hold focus', () => {
    it('leaves focus alone when a suggestion is added', () => {
      render(<MyGear gear={gear()} />)
      fireEvent.click(screen.getByRole('button', { name: 'Add dumbbells to Workout' }))
      expect(addGear).toHaveBeenCalledWith({ name: 'Dumbbells', seriesId: WORKOUT_ID })
      expect(document.body).toHaveFocus()
    })

    it("does not take the section's last suggestion's new chip for a focus target", async () => {
      render(<MyGear gear={gear()} />)
      fireEvent.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      await screen.findByRole('button', { name: 'Remove E-reader' })
      expect(document.body).toHaveFocus()
    })

    it('leaves focus alone when an item is removed', () => {
      render(<MyGear gear={gear({ workout: [BENCH, BIKE] })} />)
      fireEvent.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(removeGear).toHaveBeenCalledWith({ id: BENCH.id })
      expect(document.body).toHaveFocus()
    })
  })

  describe('a held Enter', () => {
    const held = { key: 'Enter', repeat: true }
    const first = { key: 'Enter', repeat: false }

    it.each([
      ['a remove button', () => screen.getByRole('button', { name: 'Remove Bench' })],
      ['a suggestion', () => screen.getByRole('button', { name: 'Add dumbbells to Workout' })],
      ['the Add button', () => screen.getByRole('button', { name: 'Add to Workout' })],
      ['a name field', () => nameInput('Workout')],
    ])('is not a repeat tap on %s', (_name, control) => {
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      expect(fireEvent.keyDown(control(), held)).toBe(false)
      expect(fireEvent.keyDown(control(), first)).toBe(true)
      expect(fireEvent.keyDown(control(), { key: 'a', repeat: true })).toBe(true)
    })
  })

  describe('when nobody can tell what is stored', () => {
    const FAILURES: readonly (readonly [string, () => Promise<unknown>])[] = [
      ['the call got no answer', () => Promise.reject(new Error('Failed to fetch'))],
      ['the write failed', async () => ({ error: 'Failed', code: 'failed' })],
    ]

    it.each(FAILURES)('says so for an add when %s', async (_case, fail) => {
      const user = userEvent.setup()
      addGear.mockImplementationOnce(fail)
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      const alert = await within(part('Workout')).findByRole('alert')
      expect(alert).toHaveTextContent(UNSURE_ADD)
      expect(within(alert).getByRole('button', { name: 'Reload' })).toHaveClass('min-h-11')
      expect(nameInput('Workout')).toHaveValue('Rope')
      expect(within(section()).queryByRole('button', { name: 'Remove Rope' })).toBeNull()
      await user.click(addButton('Workout'))
      expect(addGear).toHaveBeenCalledTimes(2)
    })

    it.each(FAILURES)('says so for a remove when %s', async (_case, fail) => {
      const user = userEvent.setup()
      removeGear.mockImplementationOnce(fail)
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      const alert = await within(part('Workout')).findByRole('alert')
      expect(alert).toHaveTextContent(UNSURE_REMOVE)
      expect(within(alert).getByRole('button', { name: 'Reload' })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(removeGear).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['a remove answered Too many requests', async () => ({ error: 'x', code: 'rate_limited' })],
      [
        'a remove turned away signed out',
        () => Promise.reject(new Error(SIGNED_OUT_ACTION_MESSAGE)),
      ],
    ])('keeps the plain message for %s', async (_case, fail) => {
      const user = userEvent.setup()
      removeGear.mockImplementationOnce(fail)
      render(<MyGear gear={gear({ workout: [BENCH] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(SAVE_ERROR)
    })

    it('keeps the plain message for an add turned away signed out', async () => {
      const user = userEvent.setup()
      addGear.mockRejectedValueOnce(new Error(SIGNED_OUT_ACTION_MESSAGE))
      render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(SAVE_ERROR)
    })
  })

  describe('removing', () => {
    it('removes at once, saves by id and announces it', async () => {
      const user = userEvent.setup()
      const call = deferred()
      removeGear.mockReturnValueOnce(call.promise)
      render(<MyGear gear={gear({ workout: [BENCH], stretch: [MAT] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(removeGear).toHaveBeenCalledWith({ id: BENCH.id })
      expect(screen.queryByRole('button', { name: 'Remove Bench' })).toBeNull()
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      call.settle({ data: { id: BENCH.id } })
      expect(await screen.findByText('Removed Bench')).toBe(screen.getByRole('status'))
      expect(screen.getByRole('button', { name: 'Add bench to Workout' })).toBeInTheDocument()
    })

    it('puts the item back where it was and alerts in its section when the save returns an error', async () => {
      const user = userEvent.setup()
      removeGear.mockResolvedValueOnce({ error: 'Failed to remove gear', code: 'failed' })
      const rope: GearItem = { id: SAVED_ID, name: 'Rope' }
      render(<MyGear gear={gear({ workout: [BENCH, BIKE, rope] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bike' }))
      expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(UNSURE_REMOVE)
      const names = within(list('Workout'))
        .getAllByRole('button', { name: /^Remove / })
        .map((button) => button.getAttribute('aria-label'))
      expect(names).toEqual(['Remove Bench', 'Remove Bike', 'Remove Rope'])
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
    })

    it('puts the item back and alerts when the save throws', async () => {
      const user = userEvent.setup()
      removeGear.mockRejectedValueOnce(new Error('network'))
      render(<MyGear gear={gear({ other: [BENCH] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(await within(part('Other')).findByRole('alert')).toHaveTextContent(UNSURE_REMOVE)
      expect(
        within(list('Other')).getByRole('button', { name: 'Remove Bench' }),
      ).toBeInTheDocument()
    })

    describe('when the remove fails after the same name was added again', () => {
      const REMOVE_FAILED = { error: 'Failed to remove gear', code: 'failed' }
      let consoleError: ReturnType<typeof vi.spyOn>

      beforeEach(() => {
        consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      })

      afterEach(() => {
        consoleError.mockRestore()
      })

      function benchChips(): HTMLElement[] {
        return within(section()).queryAllByRole('button', { name: 'Remove Bench' })
      }

      it('shows one chip, the row that never left, while the re-add is still open and after it is refused', async () => {
        const user = userEvent.setup()
        const removal = deferred()
        const adding = deferred()
        removeGear.mockReturnValueOnce(removal.promise)
        addGear.mockReturnValueOnce(adding.promise)
        render(<MyGear gear={gear({ workout: [BENCH] })} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        await user.click(screen.getByRole('button', { name: 'Add bench to Workout' }))
        removal.settle(REMOVE_FAILED)
        expect(await screen.findByRole('alert')).toHaveTextContent(UNSURE_REMOVE)
        expect(benchChips()).toHaveLength(1)
        expect(benchChips()[0]).not.toHaveAttribute('aria-disabled', 'true')
        adding.settle({
          error: 'Already in your gear',
          code: 'duplicate',
          series: { id: WORKOUT_ID, title: 'Workout' },
        })
        expect(await screen.findByText('Already in your gear, under Workout')).toBeInTheDocument()
        expect(benchChips()).toHaveLength(1)
        expect(consoleError).not.toHaveBeenCalled()
        await user.click(benchChips()[0] as HTMLElement)
        expect(removeGear).toHaveBeenLastCalledWith({ id: BENCH.id })
      })

      it('takes the id of the re-add when that then saves', async () => {
        const user = userEvent.setup()
        const removal = deferred()
        const adding = deferred()
        removeGear.mockReturnValueOnce(removal.promise)
        addGear.mockReturnValueOnce(adding.promise)
        render(<MyGear gear={gear({ workout: [BENCH], stretch: [MAT] })} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        await user.click(screen.getByRole('button', { name: 'Add bench to Workout' }))
        removal.settle(REMOVE_FAILED)
        await screen.findByRole('alert')
        adding.settle({ data: { id: SAVED_ID, name: 'Bench', seriesId: WORKOUT_ID } })
        await screen.findByText('Added Bench to Workout')
        expect(benchChips()).toHaveLength(1)
        expect(screen.getByRole('button', { name: 'Remove Yoga mat' })).toBeInTheDocument()
        expect(consoleError).not.toHaveBeenCalled()
        await user.click(benchChips()[0] as HTMLElement)
        expect(removeGear).toHaveBeenLastCalledWith({ id: SAVED_ID })
      })

      it('shows the re-add in the section it saved to, typed into another section', async () => {
        const user = userEvent.setup()
        const removal = deferred()
        const adding = deferred()
        removeGear.mockReturnValueOnce(removal.promise)
        addGear.mockReturnValueOnce(adding.promise)
        render(<MyGear gear={gear({ workout: [BENCH] })} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        await typeAndAdd(user, 'Other', 'Bench')
        removal.settle(REMOVE_FAILED)
        await screen.findByRole('alert')
        expect(within(list('Workout')).getByRole('button', { name: 'Remove Bench' })).toBeVisible()
        adding.settle({ data: { id: SAVED_ID, name: 'Bench', seriesId: null } })
        await screen.findByText('Added Bench to Other')
        expect(benchChips()).toHaveLength(1)
        expect(within(list('Other')).getByRole('button', { name: 'Remove Bench' })).toBeVisible()
      })

      it('leaves a re-add that already saved in place', async () => {
        const user = userEvent.setup()
        const removal = deferred()
        removeGear.mockReturnValueOnce(removal.promise)
        render(<MyGear gear={gear({ workout: [BENCH] })} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        await user.click(screen.getByRole('button', { name: 'Add bench to Workout' }))
        await screen.findByText('Added Bench to Workout')
        removal.settle(REMOVE_FAILED)
        expect(await screen.findByRole('alert')).toHaveTextContent(UNSURE_REMOVE)
        expect(benchChips()).toHaveLength(1)
        expect(consoleError).not.toHaveBeenCalled()
        await user.click(benchChips()[0] as HTMLElement)
        expect(removeGear).toHaveBeenLastCalledWith({ id: SAVED_ID })
      })
    })

    it('moves focus to the next item, across sections', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear({ workout: [BENCH, BIKE], stretch: [MAT] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(screen.getByRole('button', { name: 'Remove Bike' })).toHaveFocus()
      await user.click(screen.getByRole('button', { name: 'Remove Bike' }))
      expect(screen.getByRole('button', { name: 'Remove Yoga mat' })).toHaveFocus()
    })

    it('moves focus to the item before when the last one goes', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear({ workout: [BENCH], other: [MAT] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Yoga mat' }))
      expect(screen.getByRole('button', { name: 'Remove Bench' })).toHaveFocus()
    })

    it("moves focus to the item's own section field when nothing is left", async () => {
      const user = userEvent.setup()
      render(<MyGear gear={gear({ stretch: [BENCH] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(nameInput('Stretch')).toHaveFocus()
    })
  })

  describe('when the page sends a new view', () => {
    it('shows an item under its activity once that activity is marked elsewhere', () => {
      const { rerender } = render(<MyGear gear={{ sections: [], other: [MAT] }} />)
      expect(within(list('Other')).getByText('Yoga mat')).toBeInTheDocument()
      rerender(
        <MyGear
          gear={{
            sections: [{ seriesId: STRETCH_ID, title: 'Stretch', items: [MAT], suggestions: [] }],
            other: [],
          }}
        />,
      )
      expect(within(list('Stretch')).getByText('Yoga mat')).toBeInTheDocument()
      expect(within(part('Other')).getByText('Nothing yet')).toBeInTheDocument()
    })

    it('moves an item to Other once its activity is unmarked, and lists an item added elsewhere', () => {
      const { rerender } = render(<MyGear gear={gear({ workout: [BENCH] })} />)
      rerender(<MyGear gear={{ sections: [], other: [BENCH, BIKE] }} />)
      expect(screen.queryByRole('group', { name: 'Workout' })).toBeNull()
      const names = within(list('Other'))
        .getAllByRole('button', { name: /^Remove / })
        .map((button) => button.getAttribute('aria-label'))
      expect(names).toEqual(['Remove Bench', 'Remove Bike'])
    })

    it('keeps an add still open, and swaps in its saved row when it answers', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      const { rerender } = render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      rerender(<MyGear gear={gear({ other: [BIKE] })} />)
      expect(within(list('Workout')).getByText('Rope')).toBeInTheDocument()
      expect(within(list('Other')).getByText('Bike')).toBeInTheDocument()
      call.settle({ data: { id: SAVED_ID, name: 'Rope', seriesId: WORKOUT_ID } })
      expect(await screen.findByText('Added Rope to Workout')).toBe(screen.getByRole('status'))
      expect(within(list('Workout')).getByRole('button', { name: 'Remove Rope' })).toHaveAttribute(
        'id',
        `me-gear-remove-${SAVED_ID}`,
      )
    })

    it('shows an add under Other, and says so, when its activity was unmarked while it was open', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      const { rerender } = render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Morning run', 'Bottle')
      rerender(<MyGear gear={{ sections: [], other: [] }} />)
      expect(within(list('Other')).getByText('Bottle')).toBeInTheDocument()
      call.settle({ data: { id: SAVED_ID, name: 'Bottle', seriesId: RUN_ID } })
      expect(await screen.findByText('Added Bottle to Other')).toBe(screen.getByRole('status'))
      expect(within(list('Other')).getByRole('button', { name: 'Remove Bottle' })).toBeEnabled()
    })

    it('shows one chip when the new view already holds an add still open', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      const rope: GearItem = { id: SAVED_ID, name: 'Rope' }
      const { rerender } = render(<MyGear gear={gear()} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      rerender(<MyGear gear={gear({ workout: [rope] })} />)
      expect(screen.getAllByRole('button', { name: 'Remove Rope' })).toHaveLength(1)
      call.settle({ data: { id: SAVED_ID, name: 'Rope', seriesId: WORKOUT_ID } })
      expect(await screen.findByText('Added Rope to Workout')).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Remove Rope' })).toHaveLength(1)
    })

    it('keeps an item whose remove is still open off the list, and puts it back if that fails', async () => {
      const user = userEvent.setup()
      const call = deferred()
      removeGear.mockReturnValueOnce(call.promise)
      const { rerender } = render(<MyGear gear={gear({ workout: [BENCH] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      rerender(<MyGear gear={gear({ workout: [BENCH], other: [BIKE] })} />)
      expect(screen.queryByRole('button', { name: 'Remove Bench' })).toBeNull()
      expect(within(list('Other')).getByText('Bike')).toBeInTheDocument()
      call.settle({ error: 'Failed to remove gear', code: 'failed' })
      expect(await within(part('Workout')).findByRole('alert')).toHaveTextContent(UNSURE_REMOVE)
      expect(screen.getAllByRole('button', { name: 'Remove Bench' })).toHaveLength(1)
    })

    it('puts a failed remove back after the items that came before it, once a new view drops one of them', async () => {
      const user = userEvent.setup()
      const call = deferred()
      removeGear.mockReturnValueOnce(call.promise)
      const rope: GearItem = { id: SAVED_ID, name: 'Rope' }
      const { rerender } = render(<MyGear gear={gear({ other: [BENCH, BIKE, rope] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bike' }))
      // Bench was removed elsewhere: the list is shorter now than when the remove started.
      rerender(<MyGear gear={gear({ other: [BIKE, rope] })} />)
      call.settle({ error: 'Failed to remove gear', code: 'failed' })
      expect(await within(part('Other')).findByRole('alert')).toHaveTextContent(UNSURE_REMOVE)
      const names = within(list('Other'))
        .getAllByRole('button', { name: /^Remove / })
        .map((button) => button.getAttribute('aria-label'))
      expect(names).toEqual(['Remove Bike', 'Remove Rope'])
    })

    it('puts a failed remove first when none of the items before it is left', async () => {
      const user = userEvent.setup()
      const call = deferred()
      removeGear.mockReturnValueOnce(call.promise)
      const { rerender } = render(<MyGear gear={gear({ other: [BENCH, BIKE] })} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bike' }))
      rerender(<MyGear gear={gear({ other: [BIKE, MAT] })} />)
      call.settle({ error: 'Failed to remove gear', code: 'failed' })
      expect(await within(part('Other')).findByRole('alert')).toHaveTextContent(UNSURE_REMOVE)
      const names = within(list('Other'))
        .getAllByRole('button', { name: /^Remove / })
        .map((button) => button.getAttribute('aria-label'))
      expect(names).toEqual(['Remove Bike', 'Remove Yoga mat'])
    })

    describe('that is older than a save already answered', () => {
      it('does not bring back an item whose remove has saved', async () => {
        const user = userEvent.setup()
        const { rerender } = render(<MyGear gear={gear({ workout: [BENCH], other: [BIKE] })} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        expect(await screen.findByText('Removed Bench')).toBe(screen.getByRole('status'))
        // A view rendered before the delete, delivered after its answer.
        rerender(<MyGear gear={gear({ workout: [BENCH], other: [BIKE] })} />)
        expect(screen.queryByRole('button', { name: 'Remove Bench' })).toBeNull()
        expect(within(list('Other')).getByText('Bike')).toBeInTheDocument()
      })

      it('does not drop an add that has saved, until a view has held it', async () => {
        const user = userEvent.setup()
        const rope: GearItem = { id: SAVED_ID, name: 'Rope' }
        const { rerender } = render(<MyGear gear={gear()} />)
        await typeAndAdd(user, 'Workout', 'Rope')
        expect(await screen.findByText('Added Rope to Workout')).toBeInTheDocument()
        // A view rendered before the insert, delivered after its answer.
        rerender(<MyGear gear={gear()} />)
        expect(
          within(list('Workout')).getAllByRole('button', { name: 'Remove Rope' }),
        ).toHaveLength(1)
        rerender(<MyGear gear={gear({ workout: [rope] })} />)
        expect(screen.getAllByRole('button', { name: 'Remove Rope' })).toHaveLength(1)
        // Once a view has held it, a later view without it (removed elsewhere) is the truth.
        rerender(<MyGear gear={gear()} />)
        expect(screen.queryByRole('button', { name: 'Remove Rope' })).toBeNull()
      })
    })

    it('keeps its own list when rendered again with the same view', async () => {
      const user = userEvent.setup()
      const view = gear()
      const { rerender } = render(<MyGear gear={view} />)
      await typeAndAdd(user, 'Workout', 'Rope')
      expect(await screen.findByText('Added Rope to Workout')).toBeInTheDocument()
      rerender(<MyGear gear={view} />)
      expect(within(list('Workout')).getByText('Rope')).toBeInTheDocument()
    })
  })

  describe('sections with the same name', () => {
    const YOGA_ONE = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1'
    const YOGA_TWO = 'f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2'
    const twins: MyGearView = {
      sections: [
        { seriesId: YOGA_ONE, title: 'Yoga', items: [], suggestions: [] },
        { seriesId: YOGA_TWO, title: ' yoga', items: [MAT], suggestions: [] },
        { seriesId: RUN_ID, title: 'Other', items: [], suggestions: [] },
      ],
      other: [],
    }

    it('numbers a repeated title, and a series titled Other, so every name is unique', () => {
      render(<MyGear gear={twins} />)
      const headings = within(section()).getAllByRole('heading', { level: 3 })
      expect(headings.map((heading) => heading.textContent)).toEqual([
        'Yoga',
        ' yoga (2)',
        'Other (2)',
        'Other',
      ])
      for (const name of ['Yoga', 'yoga (2)', 'Other (2)', 'Other']) {
        expect(part(name)).toBeInTheDocument()
        expect(nameInput(name)).toBeInTheDocument()
        expect(addButton(name)).toBeInTheDocument()
      }
      expect(within(list('yoga (2)')).getByText('Yoga mat')).toBeInTheDocument()
    })

    it('names the numbered section a duplicate is already in', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={twins} />)
      await typeAndAdd(user, 'Other', 'yoga mat')
      expect(within(part('Other')).getByRole('alert')).toHaveTextContent(
        'Already in your gear, under yoga (2)',
      )
    })

    it('never numbers a section into the name of a real title', () => {
      const YOGA_THREE = 'f3f3f3f3-f3f3-4f3f-8f3f-f3f3f3f3f3f3'
      const OTHER_TWO = 'f4f4f4f4-f4f4-4f4f-8f4f-f4f4f4f4f4f4'
      render(
        <MyGear
          gear={{
            sections: [
              { seriesId: RUN_ID, title: 'Other', items: [], suggestions: [] },
              { seriesId: OTHER_TWO, title: 'Other (2)', items: [], suggestions: [] },
              { seriesId: YOGA_ONE, title: 'Yoga', items: [], suggestions: [] },
              { seriesId: YOGA_TWO, title: 'Yoga', items: [], suggestions: [] },
              { seriesId: YOGA_THREE, title: 'yoga (2)', items: [], suggestions: [] },
            ],
            other: [],
          }}
        />,
      )
      const headings = within(section()).getAllByRole('heading', { level: 3 })
      expect(headings.map((heading) => heading.textContent)).toEqual([
        'Other (3)',
        'Other (2)',
        'Yoga',
        'Yoga (3)',
        'yoga (2)',
        'Other',
      ])
    })

    it.each([
      ['a twin', { id: YOGA_TWO, title: ' yoga' }, 'yoga (2)'],
      ['a series titled Other', { id: RUN_ID, title: 'Other' }, 'Other (2)'],
      ['no series', null, 'Other'],
      [
        'a series titled Other this view does not show',
        { id: SAVED_ID, title: 'other' },
        'other (3)',
      ],
    ])(
      "names the section as shown when the action's duplicate refusal points at %s",
      async (_label, series, shown) => {
        const user = userEvent.setup()
        addGear.mockResolvedValueOnce({ error: 'Already in your gear', code: 'duplicate', series })
        render(<MyGear gear={twins} />)
        await typeAndAdd(user, 'Yoga', 'Strap')
        expect(await within(part('Yoga')).findByRole('alert')).toHaveTextContent(
          new RegExp(`^Already in your gear, under ${shown.replace(/[()]/g, '\\$&')}$`),
        )
      },
    )

    it('announces an add by the numbered name', async () => {
      const user = userEvent.setup()
      render(<MyGear gear={twins} />)
      await typeAndAdd(user, 'Other (2)', 'Strap')
      expect(await screen.findByText('Added Strap to Other (2)')).toBe(screen.getByRole('status'))
    })

    it('passes axe', async () => {
      render(
        <main>
          <MyGear gear={twins} />
        </main>,
      )
      expect(await axe(document.body)).toHaveNoViolations()
    })
  })

  describe('accessibility', () => {
    it('gives every name field a visible label tied to it, "Add to <activity>"', () => {
      render(<MyGear gear={gear()} />)
      for (const name of ['Workout', 'Stretch', 'Read', 'Code', 'Morning run', 'Other']) {
        const input = nameInput(name)
        const label = within(part(name)).getByText(`Add to ${name}`, { selector: 'label' })
        expect(label).toBeVisible()
        expect(label).not.toHaveClass('sr-only')
        expect(label).toHaveAttribute('for', input.id)
        expect(input).not.toHaveAttribute('aria-label')
      }
    })

    it('mutes the add label so it reads below the section heading (#780)', () => {
      render(<MyGear gear={gear()} />)
      const label = within(part('Workout')).getByText('Add to Workout', { selector: 'label' })
      expect(label).toHaveClass('text-muted-foreground')
    })

    it('passes axe when empty', async () => {
      render(
        <main>
          <MyGear gear={gear()} />
        </main>,
      )
      expect(await axe(document.body)).toHaveNoViolations()
    })

    it('passes axe with no marked activity', async () => {
      render(
        <main>
          <MyGear gear={NO_SECTIONS} />
        </main>,
      )
      expect(await axe(document.body)).toHaveNoViolations()
    })

    it('passes axe with items and an alert showing', async () => {
      const user = userEvent.setup()
      render(
        <main>
          <MyGear gear={gear({ workout: [BENCH], stretch: [MAT], other: [BIKE] })} />
        </main>,
      )
      await typeAndAdd(user, 'Workout', '<')
      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(await axe(document.body)).toHaveNoViolations()
    })
  })
})

describe('MyGear remove tooltip', () => {
  it('says "Remove" on keyboard focus', () => {
    render(<MyGear gear={gear({ workout: [BENCH] })} />)
    const button = screen.getByRole('button', { name: 'Remove Bench' })
    act(() => button.focus())
    expect(screen.getByRole('tooltip').textContent).toBe('Remove')
  })
})
