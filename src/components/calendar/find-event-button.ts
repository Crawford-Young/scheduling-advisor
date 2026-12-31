export interface EventButtonQuery {
  readonly title: string
  readonly start: Date
  readonly use24h: boolean
}

const HALF_DAY_HOURS = 12
const MINUTES_PER_HOUR = 60

const pad = (value: number): string => String(value).padStart(2, '0')
const hour12 = (date: Date): number => date.getHours() % HALF_DAY_HOURS || HALF_DAY_HOURS
const period = (date: Date): string => (date.getHours() < HALF_DAY_HOURS ? 'AM' : 'PM')
// The library writes dates in US English, in the browser's zone.
const weekday = (date: Date, width: 'long' | 'short'): string =>
  date.toLocaleDateString('en-US', { weekday: width })

function buttons(root: ParentNode | undefined | null): HTMLButtonElement[] {
  return root ? [...root.querySelectorAll('button')] : []
}

function namesEvent(button: Element, title: string): boolean {
  return [button, ...button.querySelectorAll('*')].some((part) => part.textContent === title)
}

// A timed chip holds its range ("2:00–3:00 PM", "11:00 AM–1:00 PM", "14:00–15:00"),
// or says it continues when it fills the day from midnight to midnight.
function startsAt(text: string, { start, use24h }: EventButtonQuery): boolean {
  if (text.includes(', continues all day')) return start.getHours() + start.getMinutes() === 0
  const minutes = pad(start.getMinutes())
  if (use24h) return text.includes(`${pad(start.getHours())}:${minutes}–`)
  const range = new RegExp(
    `(?<![\\d:])${hour12(start)}:${minutes}(?: (AM|PM))?–\\d{1,2}:\\d{2} (AM|PM)`,
  ).exec(text)
  return range !== null && (range[1] ?? range[2]) === period(start)
}

// The button standing for hours left out of the grid says which day and side.
function holdsHidden(text: string, start: Date): boolean {
  const edge = /(before|after) (\d{1,2})(?::00)?(am|pm)? on (.+)$/.exec(text)
  if (edge === null || edge[4] !== `${weekday(start, 'long')} ${start.getDate()}`) return false
  const [, side, digits, half] = edge
  const hour = half
    ? (Number(digits) % HALF_DAY_HOURS) + (half === 'pm' ? HALF_DAY_HOURS : 0)
    : Number(digits)
  const early = start.getHours() * MINUTES_PER_HOUR + start.getMinutes() < hour * MINUTES_PER_HOUR
  return side === 'before' ? early : !early
}

function inGrid(grid: Element, query: EventButtonQuery): HTMLButtonElement | undefined {
  const { title, start } = query
  const header = `${weekday(start, 'short')} ${start.getDate()}`
  const day = buttons(grid)
    .filter((button) => /^[A-Z][a-z]{2} \d+$/.test(button.textContent))
    .findIndex((button) => button.textContent === header)
  if (day < 0) return undefined

  const chips = buttons(grid.querySelectorAll('[data-chip-layer]')[day])
  const chip = chips.find(
    (button) => namesEvent(button, title) && startsAt(button.textContent, query),
  )
  if (chip) return chip

  const allDayRow = [...grid.querySelectorAll('div')].find(
    (row) => row.firstElementChild?.textContent === 'All day',
  )
  const allDay = buttons(allDayRow?.children[day + 1]).find(
    (button) => button.textContent === title,
  )
  return allDay ?? buttons(grid).find((button) => holdsHidden(button.textContent, start))
}

function inMonth(month: Element, query: EventButtonQuery): HTMLButtonElement | undefined {
  const { title, start, use24h } = query
  const label = start.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  })
  const cell = month.querySelector(`button[aria-label="${label}"]`)?.parentElement
  const minutes = start.getMinutes() === 0 ? '' : `:${pad(start.getMinutes())}`
  const time = use24h
    ? `${pad(start.getHours())}:${pad(start.getMinutes())}`
    : `${hour12(start)}${minutes}${period(start).toLowerCase()}`
  const pills = buttons(cell)
  return (
    pills.find((button) => button.textContent === `${time} ${title}`) ??
    pills.find((button) => button.textContent === title)
  )
}

/**
 * The calendar's button for the event with this title starting at `start`, found
 * by what it shows: the library puts no event id on the page. Null when the
 * event is not drawn (another range, or folded into Month's "more").
 */
export function findEventButton(root: ParentNode, query: EventButtonQuery): HTMLElement | null {
  const grid = root.querySelector('[data-testid="week-calendar"]')
  if (grid) return inGrid(grid, query) ?? null
  const month = root.querySelector('[data-testid="month-calendar"]')
  return (month && inMonth(month, query)) ?? null
}
