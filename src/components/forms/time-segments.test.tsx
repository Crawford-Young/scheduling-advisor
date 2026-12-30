/**
 * The rule for a time field: a value arriving while it has the focus does not
 * change what the next keys do there. Random key sequences, each compared with
 * the same keys on a field that had the value before it took the focus.
 * `TIME_SEGMENT_SEED` and `TIME_SEGMENT_RUNS` change the run.
 */
import * as React from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TimeInput } from '@crawfordyoung/ui'
import { afterEach, describe, expect, it } from 'vitest'
import { TimeSegments } from './time-segments'

const SEED = Number(process.env.TIME_SEGMENT_SEED ?? 1)
const RUNS = Number(process.env.TIME_SEGMENT_RUNS ?? 250)
const MS_PER_RUN = 100

type Random = <Item>(items: readonly Item[]) => Item

/** mulberry32: the same seed gives the same sequences. */
function seeded(seed: number): Random {
  let state = seed
  return (items) => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const fraction = ((t ^ (t >>> 14)) >>> 0) / 4294967296
    return items[Math.floor(fraction * items.length)]!
  }
}

type Target = 'hour' | 'minute' | 'AM' | 'PM'
type Selection = 'kept' | 'all' | 'first' | 'rest' | 'start' | 'middle' | 'end'
interface Step {
  readonly select: Selection
  readonly key: string
}
interface Sequence {
  readonly use24h: boolean
  readonly target: Target
  readonly before: string
  readonly update: string
  readonly steps: readonly Step[]
  /** How many steps are pressed before the update arrives. */
  readonly arrives: number
  readonly leave: 'tab' | 'blur'
}

const HOURS = ['00', '01', '02', '09', '11', '12', '13', '14', '21', '23']
const MINUTES = ['00', '05', '30', '45', '59']
const EDIT_KEYS = ['0', '1', '2', '3', '5', '9', '{Backspace}', '{Delete}']
const ANYWHERE: readonly Selection[] = ['kept', 'kept', 'kept', 'all', 'start', 'end']
/** Places inside a text, which are the same place only in texts of one length. */
const INSIDE: readonly Selection[] = [...ANYWHERE, 'first', 'rest', 'middle']

const hourText = (time: string, use24h: boolean): string =>
  use24h ? time.slice(0, 2) : String(Number(time.slice(0, 2)) % 12 || 12)

function sequence(random: Random): Sequence {
  const use24h = random([true, false])
  const target = random<Target>(
    use24h ? ['hour', 'minute'] : ['hour', 'hour', 'minute', 'AM', 'PM'],
  )
  const before = `${random(HOURS)}:${random(MINUTES)}`
  const update = `${random(HOURS)}:${random(MINUTES)}`
  const sameLength =
    target !== 'hour' || hourText(before, use24h).length === hourText(update, use24h).length
  const button = target === 'AM' || target === 'PM'
  const length = random([0, 1, 2, 3, 4])
  const arrives = random(Array.from({ length: length + 1 }, (_, i) => i))
  const steps = Array.from({ length }, (_, i): Step => {
    if (button) return { select: 'kept', key: random([' ', '{Enter}']) }
    // Enter before the update reports a value worked out without it.
    const keys = i < arrives ? EDIT_KEYS : [...EDIT_KEYS, '{Enter}']
    // In texts of different lengths, only the first place is the same in both.
    const places = sameLength ? INSIDE : i === 0 ? ANYWHERE : (['kept'] as const)
    return { select: random<Selection>(places), key: random(keys) }
  })
  // A button reports on the press, so the update has to come first.
  return {
    use24h,
    target,
    before,
    update,
    steps,
    arrives: button ? 0 : arrives,
    leave: random(['tab', 'blur']),
  }
}

function select(field: HTMLInputElement, selection: Selection): void {
  const end = field.value.length
  const ranges: Record<Exclude<Selection, 'kept'>, readonly [number, number]> = {
    all: [0, end],
    first: [0, Math.min(1, end)],
    rest: [Math.min(1, end), end],
    start: [0, 0],
    middle: [Math.min(1, end), Math.min(1, end)],
    end: [end, end],
  }
  if (selection !== 'kept') field.setSelectionRange(...ranges[selection])
}

interface Outcome {
  readonly reports: readonly string[]
  readonly shown: readonly string[]
}

async function run(plan: Sequence, updateFirst: boolean): Promise<Outcome> {
  const user = userEvent.setup({ delay: null })
  const reports: string[] = []
  let arrive: (value: string) => void = () => undefined

  function Field(): React.JSX.Element {
    const [value, setValue] = React.useState(plan.before)
    arrive = setValue
    return (
      <TimeSegments>
        <TimeInput
          value={value}
          use24h={plan.use24h}
          onChange={(next) => {
            reports.push(next)
            setValue(next)
          }}
        />
      </TimeSegments>
    )
  }

  render(<Field />)
  const hour = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Hour' })
  const minute = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Minute' })
  const update = async (): Promise<void> => act(async () => arrive(plan.update))
  if (updateFirst) await update()

  const field = plan.target === 'hour' ? hour : minute
  const button = plan.target === 'AM' || plan.target === 'PM'
  const focused = button ? screen.getByRole('button', { name: plan.target }) : field
  act(() => focused.focus())
  if (!button) field.select()

  for (let i = 0; i <= plan.steps.length; i += 1) {
    if (!updateFirst && i === plan.arrives) await update()
    const step = plan.steps[i]
    if (step === undefined) break
    if (!button) select(field, step.select)
    await user.keyboard(step.key)
  }
  if (plan.leave === 'tab') await user.tab()
  else act(() => (document.activeElement as HTMLElement).blur())

  const pressed = plan.use24h
    ? []
    : [screen.getByRole('button', { name: 'PM' }).getAttribute('aria-pressed')!]
  return { reports, shown: [hour.value, minute.value, ...pressed] }
}

afterEach(cleanup)

describe('TimeSegments, a value arriving in a focused field', () => {
  it(
    `changes nothing the next keys do (seed ${String(SEED)}, ${String(RUNS)} sequences)`,
    async () => {
      const random = seeded(SEED)
      for (let i = 0; i < RUNS; i += 1) {
        const plan = sequence(random)
        const expected = await run(plan, true)
        cleanup()
        const actual = await run(plan, false)
        cleanup()
        expect(
          actual,
          `seed ${String(SEED)}, sequence ${String(i)}: ${JSON.stringify(plan)}`,
        ).toEqual(expected)
      }
    },
    RUNS * MS_PER_RUN,
  )
})
