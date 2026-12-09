import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GearItem } from '@/lib/gear'
import { MyGear } from './my-gear'

const addGear = vi.fn()
const removeGear = vi.fn()

vi.mock('@/server/actions/gear', () => ({
  addGear: (...args: unknown[]) => addGear(...args),
  removeGear: (...args: unknown[]) => removeGear(...args),
}))

const BENCH: GearItem = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Bench',
  group: 'workout',
}
const BIKE: GearItem = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Bike',
  group: 'workout',
}
const MAT: GearItem = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Yoga mat',
  group: 'stretch',
}
const SAVED_ID = '44444444-4444-4444-8444-444444444444'
const SAVE_ERROR = 'Could not save. Try again.'
const TARGET_CLASSES = ['h-11', 'min-h-11']

type User = ReturnType<typeof userEvent.setup>

function section(): HTMLElement {
  return screen.getByRole('region', { name: 'My gear' })
}

function group(name: string): HTMLElement {
  return screen.getByRole('list', { name })
}

function nameInput(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Add gear' })
}

async function chooseGroup(user: User, option: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: 'Group' }))
  const listbox = await screen.findByRole('listbox')
  await user.click(within(listbox).getByText(option))
}

async function typeAndAdd(user: User, text: string): Promise<void> {
  await user.type(nameInput(), text)
  await user.click(screen.getByRole('button', { name: 'Add' }))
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
  addGear.mockReset().mockImplementation(async (input: { name: string; group: string }) => ({
    data: { id: SAVED_ID, name: input.name, group: input.group },
  }))
  removeGear.mockReset().mockImplementation(async (input: { id: string }) => ({
    data: { id: input.id },
  }))
})

describe('MyGear', () => {
  describe('layout', () => {
    it('is a section labelled by its h2, with the privacy line', () => {
      render(<MyGear items={[BENCH]} />)
      expect(within(section()).getByRole('heading', { level: 2, name: 'My gear' })).toBeVisible()
      expect(within(section()).getByText('Private. Friends never see this.')).toBeInTheDocument()
    })

    it('shows the five groups as h3s in order, each list labelled by its heading', () => {
      render(<MyGear items={[]} />)
      const headings = within(section()).getAllByRole('heading', { level: 3 })
      expect(headings.map((heading) => heading.textContent)).toEqual([
        'Workout',
        'Stretch',
        'Read',
        'Code',
        'Other',
      ])
      for (const name of ['Workout', 'Stretch', 'Read', 'Code']) {
        expect(group(name)).toBeInTheDocument()
      }
    })

    it('puts each owned item in its group with a "Remove <name>" button', () => {
      render(<MyGear items={[BENCH, MAT]} />)
      expect(within(group('Workout')).getByText('Bench')).toBeInTheDocument()
      expect(within(group('Workout')).getByRole('button', { name: 'Remove Bench' })).toBeEnabled()
      expect(within(group('Stretch')).getByText('Yoga mat')).toBeInTheDocument()
      expect(
        within(group('Stretch')).getByRole('button', { name: 'Remove Yoga mat' }),
      ).toBeInTheDocument()
      expect(within(group('Workout')).queryByText('Yoga mat')).not.toBeInTheDocument()
    })

    it('offers the suggestions not owned yet, named "Add <name> to <group>"', () => {
      render(<MyGear items={[BENCH, MAT]} />)
      const workout = within(group('Workout'))
      expect(workout.getByRole('button', { name: 'Add dumbbells to Workout' })).toHaveTextContent(
        'Dumbbells',
      )
      expect(workout.getByRole('button', { name: 'Add pull-up bar to Workout' })).toBeEnabled()
      expect(workout.queryByRole('button', { name: 'Add bench to Workout' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Add yoga mat to Stretch' })).toBeNull()
      expect(
        within(group('Stretch')).getByRole('button', { name: 'Add foam roller to Stretch' }),
      ).toBeInTheDocument()
    })

    it('does not offer a suggestion the person lists under another group', () => {
      render(<MyGear items={[{ ...BENCH, group: 'other' }]} />)
      expect(screen.queryByRole('button', { name: 'Add bench to Workout' })).toBeNull()
      expect(within(group('Other')).getByText('Bench')).toBeInTheDocument()
    })

    it('says "Nothing yet" under a group with no items and no suggestions, in place of an empty list', () => {
      const { unmount } = render(<MyGear items={[BENCH]} />)
      expect(screen.getByText('Nothing yet')).toBeInTheDocument()
      expect(screen.queryByRole('list', { name: 'Other' })).toBeNull()
      unmount()
      render(<MyGear items={[{ ...BENCH, group: 'other' }]} />)
      expect(screen.queryByText('Nothing yet')).toBeNull()
    })

    it('says what the list is for only while it is empty', () => {
      const { unmount } = render(<MyGear items={[]} />)
      expect(screen.getByText('Add the equipment you have.')).toBeInTheDocument()
      unmount()
      render(<MyGear items={[BENCH]} />)
      expect(screen.queryByText('Add the equipment you have.')).toBeNull()
    })

    it('has an add form: a name field, a group select and Add', () => {
      render(<MyGear items={[]} />)
      expect(nameInput()).toHaveValue('')
      expect(screen.getByRole('combobox', { name: 'Group' })).toHaveTextContent('Workout')
      expect(screen.getByRole('button', { name: 'Add' })).toHaveAttribute('type', 'submit')
    })

    // The field cuts nothing off: length is the validation's call, in characters
    // (code points), where a maxLength attribute would count UTF-16 units.
    it('takes a 40-character name whose letters are two UTF-16 units each', async () => {
      const user = userEvent.setup()
      const astral = '\u{10330}'.repeat(40)
      expect(astral).toHaveLength(80)
      render(<MyGear items={[]} />)
      await user.click(nameInput())
      await user.paste(astral)
      expect(nameInput()).toHaveValue(astral)
      await user.click(screen.getByRole('button', { name: 'Add' }))
      expect(addGear).toHaveBeenCalledWith({ name: astral, group: 'workout' })
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('takes a 40-character name pasted with spaces around it', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await user.click(nameInput())
      await user.paste(`  ${'a'.repeat(40)}  `)
      await user.click(screen.getByRole('button', { name: 'Add' }))
      expect(addGear).toHaveBeenCalledWith({ name: 'a'.repeat(40), group: 'workout' })
    })

    it('refuses a 41-character name with the length message, keeping all of it in the field', async () => {
      const user = userEvent.setup()
      const tooLong = 'a'.repeat(41)
      render(<MyGear items={[]} />)
      await user.click(nameInput())
      await user.paste(tooLong)
      await user.click(screen.getByRole('button', { name: 'Add' }))
      expect(screen.getByRole('alert')).toHaveTextContent('Keep it to 40 characters or fewer')
      expect(nameInput()).toHaveValue(tooLong)
      expect(nameInput()).toHaveAttribute('aria-invalid', 'true')
      expect(addGear).not.toHaveBeenCalled()
    })

    it('starts the group select on the group last added to', () => {
      render(<MyGear items={[BENCH, MAT]} />)
      expect(screen.getByRole('combobox', { name: 'Group' })).toHaveTextContent('Stretch')
    })

    it('makes every control at least 44px', () => {
      render(<MyGear items={[BENCH, MAT]} />)
      const controls = [
        ...within(section()).getAllByRole('button'),
        screen.getByRole('combobox', { name: 'Group' }),
        nameInput(),
      ]
      expect(controls.length).toBeGreaterThan(10)
      for (const control of controls) {
        const classes = control.className.split(/\s+/)
        expect(TARGET_CLASSES.some((name) => classes.includes(name))).toBe(true)
      }
    })

    it('uses no text-opacity modifier for hierarchy', () => {
      const { container } = render(<MyGear items={[BENCH, MAT]} />)
      expect(container.innerHTML).not.toMatch(/text-[a-z-]+\/\d/)
    })

    it('keeps an always-present polite status region, empty until something is saved', () => {
      render(<MyGear items={[BENCH]} />)
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('adding', () => {
    it('adds a suggestion in one tap: the chip shows at once and the offer goes', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add dumbbells to Workout' }))
      expect(addGear).toHaveBeenCalledWith({ name: 'Dumbbells', group: 'workout' })
      expect(within(group('Workout')).getByText('Dumbbells')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Add dumbbells to Workout' })).toBeNull()
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      call.settle({ data: { id: SAVED_ID, name: 'Dumbbells', group: 'workout' } })
      expect(await screen.findByText('Added Dumbbells to Workout')).toBe(screen.getByRole('status'))
    })

    it('adds what was typed, cleaned, to the chosen group and clears the field', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await chooseGroup(user, 'Stretch')
      await typeAndAdd(user, '  Pull-Up   Bar ')
      expect(addGear).toHaveBeenCalledWith({ name: 'Pull-Up Bar', group: 'stretch' })
      expect(within(group('Stretch')).getByText('Pull-Up Bar')).toBeInTheDocument()
      expect(nameInput()).toHaveValue('')
      expect(await screen.findByText('Added Pull-Up Bar to Stretch')).toBeInTheDocument()
    })

    it('submits on Enter', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await user.type(nameInput(), 'Rowing machine{Enter}')
      expect(addGear).toHaveBeenCalledWith({ name: 'Rowing machine', group: 'workout' })
    })

    it('removes a just-added item by the id the save returned', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await typeAndAdd(user, 'Rope')
      await screen.findByText('Added Rope to Workout')
      await user.click(screen.getByRole('button', { name: 'Remove Rope' }))
      expect(removeGear).toHaveBeenCalledWith({ id: SAVED_ID })
    })

    it('does not let an item be removed while its save is still open', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[]} />)
      await typeAndAdd(user, 'Rope')
      const remove = screen.getByRole('button', { name: 'Remove Rope' })
      expect(remove).toHaveAttribute('aria-disabled', 'true')
      await user.click(remove)
      expect(removeGear).not.toHaveBeenCalled()
      expect(within(group('Workout')).getByText('Rope')).toBeInTheDocument()
      call.settle({ data: { id: SAVED_ID, name: 'Rope', group: 'workout' } })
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
      render(<MyGear items={[]} />)
      await typeAndAdd(user, text)
      expect(screen.getByRole('alert')).toHaveTextContent(message)
      expect(addGear).not.toHaveBeenCalled()
      expect(nameInput()).toHaveValue(text)
      expect(nameInput()).toHaveAttribute('aria-invalid', 'true')
      expect(nameInput()).toHaveAccessibleDescription(message)
    })

    it('refuses a name already listed, whatever its case, spacing or group, naming where it is', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[BENCH]} />)
      await chooseGroup(user, 'Other')
      await typeAndAdd(user, '  BENCH ')
      expect(screen.getByRole('alert')).toHaveTextContent('Already in your gear, under Workout')
      expect(addGear).not.toHaveBeenCalled()
      expect(within(section()).queryByText('BENCH')).toBeNull()
      expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1)
    })

    it('drops the field error once a later add goes through', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await typeAndAdd(user, '<')
      expect(screen.getByRole('alert')).toBeInTheDocument()
      await user.clear(nameInput())
      await typeAndAdd(user, 'Rope')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(nameInput()).not.toHaveAttribute('aria-invalid')
    })

    it.each([
      ['Enter pressed twice', async (user: User) => user.type(nameInput(), 'Rope{Enter}{Enter}')],
      [
        'Add double-clicked',
        async (user: User) => {
          await user.type(nameInput(), 'Rope')
          await user.dblClick(screen.getByRole('button', { name: 'Add' }))
        },
      ],
    ])('saves once and raises no field error for %s', async (_label, submitTwice) => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[]} />)
      await submitTwice(user)
      expect(addGear).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(nameInput()).not.toHaveAttribute('aria-invalid')
      call.settle({ data: { id: SAVED_ID, name: 'Rope', group: 'workout' } })
      expect(await screen.findByText('Added Rope to Workout')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(nameInput()).not.toHaveAttribute('aria-invalid')
    })

    it('clears a field error raised while an add was open once that add saves', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[]} />)
      await user.type(nameInput(), 'Rope{Enter}')
      await user.type(nameInput(), '  {Enter}')
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a name')
      expect(nameInput()).toHaveAttribute('aria-invalid', 'true')
      call.settle({ data: { id: SAVED_ID, name: 'Rope', group: 'workout' } })
      await screen.findByText('Added Rope to Workout')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(nameInput()).not.toHaveAttribute('aria-invalid')
    })

    it('keeps the alert of a later failed save when an earlier add saves', async () => {
      const user = userEvent.setup()
      const first = deferred()
      addGear.mockReturnValueOnce(first.promise)
      addGear.mockResolvedValueOnce({ error: 'Failed to save gear', code: 'failed' })
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add kettlebell to Workout' }))
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
      first.settle({ data: { id: SAVED_ID, name: 'Kettlebell', group: 'workout' } })
      await screen.findByText('Added Kettlebell to Workout')
      expect(screen.getByRole('alert')).toHaveTextContent(SAVE_ERROR)
    })

    it.each([
      ['saved', { data: { id: SAVED_ID, name: 'Desk', group: 'code' } }],
      ['failed', { error: 'Failed to save gear', code: 'failed' }],
    ])('refuses an empty field again once the open add has %s', async (_label, answer) => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce(answer)
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      await screen.findByText(/^Added Desk to Code$|^Could not save/)
      await user.type(nameInput(), '{Enter}')
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a name')
      expect(nameInput()).toHaveAttribute('aria-invalid', 'true')
    })

    it.each([
      ['duplicate', 'Already in your gear, under Stretch'],
      ['cap', 'You can list up to 50 items'],
      ['invalid', 'Enter a name'],
    ])(
      "shows the action's own message for a %s refusal, takes the chip back and returns the text",
      async (code, error) => {
        const user = userEvent.setup()
        addGear.mockResolvedValueOnce({ error, code })
        render(<MyGear items={[]} />)
        await typeAndAdd(user, 'Rope')
        expect(await screen.findByRole('alert')).toHaveTextContent(error)
        expect(screen.getByRole('alert')).not.toHaveTextContent(SAVE_ERROR)
        expect(within(group('Workout')).queryByText('Rope')).toBeNull()
        expect(nameInput()).toHaveValue('Rope')
        expect(screen.getByRole('status')).toBeEmptyDOMElement()
      },
    )

    it.each([
      ['unauthorized', 'Unauthorized'],
      ['rate_limited', 'Too many requests'],
      ['failed', 'Failed to save gear'],
    ])('says only "Could not save" for a %s failure', async (code, error) => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({ error, code })
      render(<MyGear items={[]} />)
      await typeAndAdd(user, 'Rope')
      expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
      expect(screen.getByRole('alert')).not.toHaveTextContent(error)
      expect(within(group('Workout')).queryByText('Rope')).toBeNull()
    })

    it('takes a suggestion chip back and offers it again when the save throws', async () => {
      const user = userEvent.setup()
      addGear.mockRejectedValueOnce(new Error('network'))
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add kettlebell to Workout' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
      expect(screen.queryByRole('button', { name: 'Remove Kettlebell' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Add kettlebell to Workout' })).toBeInTheDocument()
    })

    it('leaves newer text alone when an earlier typed add fails', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[]} />)
      await typeAndAdd(user, 'Rope')
      await user.type(nameInput(), 'Sled')
      call.settle({ error: 'Failed to save gear', code: 'failed' })
      await screen.findByRole('alert')
      expect(nameInput()).toHaveValue('Sled')
    })

    it('takes back only its own chip when an earlier add fails after a later one saved', async () => {
      const user = userEvent.setup()
      const first = deferred()
      addGear.mockReturnValueOnce(first.promise)
      render(<MyGear items={[BENCH]} />)
      await user.click(screen.getByRole('button', { name: 'Add kettlebell to Workout' }))
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      await screen.findByText('Added Desk to Code')
      first.settle({ error: 'Failed to save gear', code: 'failed' })
      expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
      expect(screen.queryByRole('button', { name: 'Remove Kettlebell' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Remove Desk' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Remove Bench' })).toBeInTheDocument()
    })

    it('clears the alert once a later save starts', async () => {
      const user = userEvent.setup()
      addGear.mockResolvedValueOnce({ error: 'Failed to save gear', code: 'failed' })
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      await screen.findByRole('alert')
      await user.click(screen.getByRole('button', { name: 'Add desk to Code' }))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(await screen.findByText('Added Desk to Code')).toBeInTheDocument()
    })
  })

  describe('focus after adding a suggestion', () => {
    it('moves to the next suggestion in the group when activated from the keyboard', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      screen.getByRole('button', { name: 'Add dumbbells to Workout' }).focus()
      await user.keyboard('{Enter}')
      expect(addGear).toHaveBeenCalledWith({ name: 'Dumbbells', group: 'workout' })
      expect(screen.getByRole('button', { name: 'Add kettlebell to Workout' })).toHaveFocus()
    })

    it('moves to the next suggestion from the middle of a group', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add laptop to Code' }))
      expect(screen.getByRole('button', { name: 'Add second monitor to Code' })).toHaveFocus()
    })

    it('moves to the suggestion before when the last of several goes', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add foam roller to Stretch' }))
      expect(screen.getByRole('button', { name: 'Add yoga mat to Stretch' })).toHaveFocus()
    })

    it("moves to the new item's remove button when the group's last suggestion goes, and stays there once saved", async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[MAT]} />)
      await user.click(screen.getByRole('button', { name: 'Add foam roller to Stretch' }))
      expect(screen.getByRole('button', { name: 'Remove Foam roller' })).toHaveFocus()
      call.settle({ data: { id: SAVED_ID, name: 'Foam roller', group: 'stretch' } })
      await screen.findByText('Added Foam roller to Stretch')
      expect(screen.getByRole('button', { name: 'Remove Foam roller' })).toHaveFocus()
    })

    it("moves to the new item's remove button when the group had one suggestion and no items", async () => {
      const user = userEvent.setup()
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      expect(screen.getByRole('button', { name: 'Remove E-reader' })).toHaveFocus()
    })

    it('moves to the name field when the focused new item is taken back by a failed save', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[]} />)
      await user.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      call.settle({ error: 'Failed to save gear', code: 'failed' })
      await screen.findByRole('alert')
      expect(nameInput()).toHaveFocus()
    })

    it('leaves focus where the person has moved it when an earlier save fails', async () => {
      const user = userEvent.setup()
      const call = deferred()
      addGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[BENCH]} />)
      await user.click(screen.getByRole('button', { name: 'Add e-reader to Read' }))
      screen.getByRole('button', { name: 'Remove Bench' }).focus()
      call.settle({ error: 'Failed to save gear', code: 'failed' })
      await screen.findByRole('alert')
      expect(screen.getByRole('button', { name: 'Remove Bench' })).toHaveFocus()
    })
  })

  describe('removing', () => {
    it('removes at once, saves by id and announces it', async () => {
      const user = userEvent.setup()
      const call = deferred()
      removeGear.mockReturnValueOnce(call.promise)
      render(<MyGear items={[BENCH, MAT]} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(removeGear).toHaveBeenCalledWith({ id: BENCH.id })
      expect(screen.queryByRole('button', { name: 'Remove Bench' })).toBeNull()
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      call.settle({ data: { id: BENCH.id } })
      expect(await screen.findByText('Removed Bench')).toBe(screen.getByRole('status'))
      expect(screen.getByRole('button', { name: 'Add bench to Workout' })).toBeInTheDocument()
    })

    it('puts the item back where it was and alerts when the save returns an error', async () => {
      const user = userEvent.setup()
      removeGear.mockResolvedValueOnce({ error: 'Failed to remove gear', code: 'failed' })
      const rope: GearItem = { ...BIKE, id: SAVED_ID, name: 'Rope' }
      render(<MyGear items={[BENCH, BIKE, rope]} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bike' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
      const names = within(group('Workout'))
        .getAllByRole('button', { name: /^Remove / })
        .map((button) => button.getAttribute('aria-label'))
      expect(names).toEqual(['Remove Bench', 'Remove Bike', 'Remove Rope'])
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
    })

    it('puts the item back and alerts when the save throws', async () => {
      const user = userEvent.setup()
      removeGear.mockRejectedValueOnce(new Error('network'))
      render(<MyGear items={[BENCH]} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
      expect(screen.getByRole('button', { name: 'Remove Bench' })).toBeInTheDocument()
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
        return within(group('Workout')).queryAllByRole('button', { name: 'Remove Bench' })
      }

      it('shows one chip, the row that never left, while the re-add is still open and after it is refused', async () => {
        const user = userEvent.setup()
        const removal = deferred()
        const adding = deferred()
        removeGear.mockReturnValueOnce(removal.promise)
        addGear.mockReturnValueOnce(adding.promise)
        render(<MyGear items={[BENCH]} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        await user.click(screen.getByRole('button', { name: 'Add bench to Workout' }))
        removal.settle(REMOVE_FAILED)
        expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
        expect(benchChips()).toHaveLength(1)
        expect(benchChips()[0]).not.toHaveAttribute('aria-disabled', 'true')
        adding.settle({ error: 'Already in your gear, under Workout', code: 'duplicate' })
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
        render(<MyGear items={[BENCH, MAT]} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        await user.click(screen.getByRole('button', { name: 'Add bench to Workout' }))
        removal.settle(REMOVE_FAILED)
        await screen.findByRole('alert')
        adding.settle({ data: { id: SAVED_ID, name: 'Bench', group: 'workout' } })
        await screen.findByText('Added Bench to Workout')
        expect(benchChips()).toHaveLength(1)
        expect(screen.getByRole('button', { name: 'Remove Yoga mat' })).toBeInTheDocument()
        expect(consoleError).not.toHaveBeenCalled()
        await user.click(benchChips()[0] as HTMLElement)
        expect(removeGear).toHaveBeenLastCalledWith({ id: SAVED_ID })
      })

      it('leaves a re-add that already saved in place', async () => {
        const user = userEvent.setup()
        const removal = deferred()
        removeGear.mockReturnValueOnce(removal.promise)
        render(<MyGear items={[BENCH]} />)
        await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
        await user.click(screen.getByRole('button', { name: 'Add bench to Workout' }))
        await screen.findByText('Added Bench to Workout')
        removal.settle(REMOVE_FAILED)
        expect(await screen.findByRole('alert')).toHaveTextContent(SAVE_ERROR)
        expect(benchChips()).toHaveLength(1)
        expect(consoleError).not.toHaveBeenCalled()
        await user.click(benchChips()[0] as HTMLElement)
        expect(removeGear).toHaveBeenLastCalledWith({ id: SAVED_ID })
      })
    })

    it('moves focus to the next item, across groups', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[MAT, BENCH, BIKE]} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(screen.getByRole('button', { name: 'Remove Bike' })).toHaveFocus()
      await user.click(screen.getByRole('button', { name: 'Remove Bike' }))
      expect(screen.getByRole('button', { name: 'Remove Yoga mat' })).toHaveFocus()
    })

    it('moves focus to the item before when the last one goes', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[BENCH, MAT]} />)
      await user.click(screen.getByRole('button', { name: 'Remove Yoga mat' }))
      expect(screen.getByRole('button', { name: 'Remove Bench' })).toHaveFocus()
    })

    it('moves focus to the name field when nothing is left', async () => {
      const user = userEvent.setup()
      render(<MyGear items={[BENCH]} />)
      await user.click(screen.getByRole('button', { name: 'Remove Bench' }))
      expect(nameInput()).toHaveFocus()
    })
  })

  describe('accessibility', () => {
    it('passes axe when empty', async () => {
      render(
        <main>
          <MyGear items={[]} />
        </main>,
      )
      expect(await axe(document.body)).toHaveNoViolations()
    })

    it('passes axe with items and an alert showing', async () => {
      const user = userEvent.setup()
      render(
        <main>
          <MyGear items={[BENCH, MAT]} />
        </main>,
      )
      await typeAndAdd(user, '<')
      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(await axe(document.body)).toHaveNoViolations()
    })
  })
})
