import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { SharedDetailsView } from './shared-details-view'
import type { SharedDetailBlock } from '@/server/queries/profile'
import { SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'

// cybond-specs#8: the profile popover renders another person's SHARED blocks
// read-only, from the server-built shape (no ids on checklist items, no
// `shared` flag — the server already dropped hidden blocks).

const NOTE: SharedDetailBlock = { id: 'n1', kind: 'note', text: 'Meet at the north gate' }
const CHECKLIST: SharedDetailBlock = {
  id: 'c1',
  kind: 'checklist',
  label: 'Bring',
  items: [
    { text: 'Water', done: true },
    { text: 'Water', done: false },
  ],
}
const LINK: SharedDetailBlock = {
  id: 'l1',
  kind: 'link',
  label: 'Trail map',
  url: 'https://maps.example.com/trail',
}
const EXERCISE: SharedDetailBlock = {
  id: 'e1',
  kind: 'exercise',
  plan: {
    routes: [
      {
        id: 'main',
        name: 'Main',
        items: [
          {
            id: 'squat',
            name: 'Goblet squat',
            dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 60 },
            cues: ['Chest up'],
            diagram: SQUAT_DIAGRAM,
          },
        ],
      },
    ],
  },
}

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

describe('SharedDetailsView', () => {
  it('renders nothing for no shared blocks', () => {
    const { container } = render(<SharedDetailsView blocks={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a note’s text', () => {
    render(<SharedDetailsView blocks={[NOTE]} />)
    expect(screen.getByText('Meet at the north gate')).toBeInTheDocument()
  })

  it('shows a checklist read-only: its label, each item and whether it is done', () => {
    render(<SharedDetailsView blocks={[CHECKLIST]} />)
    const list = screen.getByRole('list', { name: 'Bring' })
    const items = within(list).getAllByRole('listitem')
    // Repeated text is fine: item ids never reach another viewer.
    expect(items.map((li) => li.textContent)).toEqual(['Done: Water', 'Not done: Water'])
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('links an https address in a new tab, without referrer or opener', () => {
    render(<SharedDetailsView blocks={[LINK]} />)
    const link = screen.getByRole('link', { name: /Trail map/ })
    expect(link).toHaveAttribute('href', 'https://maps.example.com/trail')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('re-checks the address at render: a non-https one shows as text, never an href', () => {
    const hostile: SharedDetailBlock = { ...LINK, url: 'javascript:alert(1)' } as SharedDetailBlock
    render(<SharedDetailsView blocks={[hostile]} />)
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText('Trail map')).toBeInTheDocument()
  })

  it('shows a shared exercise plan read-only, with doses, cues and diagrams', () => {
    render(<SharedDetailsView blocks={[EXERCISE]} />)
    const plan = screen.getByRole('region', { name: 'Exercise plan' })
    const item = within(plan).getByRole('listitem', { name: 'Goblet squat' })
    expect(item).toHaveTextContent('3 sets of 8, rest 60 s')
    expect(item).toHaveTextContent('Chest up')
    expect(within(item).getByRole('img', { name: SQUAT_DIAGRAM.alt! })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('timer')).not.toBeInTheDocument()
  })

  it('gives the plan a real heading under the page h1, with items one level below', () => {
    render(
      <main>
        <h1>Sam</h1>
        <SharedDetailsView blocks={[EXERCISE]} />
      </main>,
    )
    expect(screen.getByRole('heading', { name: 'Exercise plan' }).tagName).toBe('H2')
    expect(screen.getByRole('heading', { name: 'Goblet squat' }).tagName).toBe('H3')
  })

  it('keeps heading order valid when the popover follows the page h1', async () => {
    const { container } = render(
      <main>
        <h1>Sam</h1>
        <SharedDetailsView blocks={[NOTE, EXERCISE]} />
      </main>,
    )
    expect(await axe(container, { runOnly: ['heading-order'] })).toHaveNoViolations()
  })

  it('never widens the popover: its root shrinks to the popover width and wraps long words', () => {
    const { container } = render(<SharedDetailsView blocks={[NOTE, EXERCISE]} />)
    expect(container.firstElementChild).toHaveClass(
      'w-full',
      'min-w-0',
      'max-w-full',
      'wrap-anywhere',
    )
  })

  it('has no axe violations with every kind, in either theme', async () => {
    const { container } = render(
      <main>
        <SharedDetailsView blocks={[NOTE, CHECKLIST, LINK, EXERCISE]} />
      </main>,
    )
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(container)).toHaveNoViolations()
    }
  })
})

// happy-dom lays nothing out, so the measured heights are set by hand.
function measure(scrollHeight: number, clientHeight: number): void {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight)
}

const REGION_NAME = 'Shared details'

describe('SharedDetailsView scroll region', () => {
  afterEach(() => vi.restoreAllMocks())

  it('is a named, focusable region while it scrolls', async () => {
    measure(900, 300)
    const { container } = render(
      <main>
        <SharedDetailsView blocks={[NOTE, EXERCISE]} />
      </main>,
    )
    const region = screen.getByRole('region', { name: REGION_NAME })
    expect(region).toHaveAttribute('tabindex', '0')
    expect(region).toHaveTextContent('Meet at the north gate')
    expect(region).toHaveTextContent('Goblet squat')
    expect(region).toHaveClass('overflow-y-auto', 'focus-visible:-outline-offset-2')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('adds no tab stop and no region when everything fits', async () => {
    measure(300, 300)
    const { container } = render(
      <main>
        <SharedDetailsView blocks={[NOTE, EXERCISE]} />
      </main>,
    )
    expect(screen.queryByRole('region', { name: REGION_NAME })).not.toBeInTheDocument()
    expect(container.querySelector('[tabindex]')).toBeNull()
    expect(await axe(container)).toHaveNoViolations()
  })
})
