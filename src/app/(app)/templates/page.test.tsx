import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventTemplate } from '@/lib/event-templates'
import {
  createTemplate,
  deleteTemplate,
  renameTemplate,
  updateTemplate,
} from '@/server/actions/event-templates'
import TemplatesPage, { metadata } from './page'

const getMyTemplatesMock = vi.hoisted(() => vi.fn())
const getMyGearMock = vi.hoisted(() => vi.fn())
const logError = vi.hoisted(() => vi.fn())
const listProps = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})
vi.mock('@/server/queries/event-templates', () => ({ getMyTemplates: () => getMyTemplatesMock() }))
vi.mock('@/server/queries/gear', () => ({ getMyGear: () => getMyGearMock() }))
vi.mock('@/lib/logger', () => ({ logger: { error: logError } }))
vi.mock('@/server/actions/event-templates', () => ({
  saveEventAsTemplate: vi.fn(),
  createTemplate: vi.fn(),
  updateTemplate: vi.fn(),
  renameTemplate: vi.fn(),
  deleteTemplate: vi.fn(),
}))
// The list has its own suite; here it only shows what the page handed it.
vi.mock('@/components/templates/template-list', () => ({
  TemplateList: (props: { readonly templates: readonly EventTemplate[] }) => {
    listProps(props)
    return (
      <ul>
        {props.templates.map((t) => (
          <li key={t.id}>{t.name}</li>
        ))}
      </ul>
    )
  },
}))
// The real StaggerReveal animates (motion), which happy-dom cancels after the test.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  StaggerReveal: ({
    children,
    className,
  }: {
    readonly children: React.ReactNode
    readonly className?: string
  }) => (
    <div data-testid="stagger-reveal" className={className}>
      {children}
    </div>
  ),
}))

const LEG_DAY: EventTemplate = {
  id: '0b000000-0000-4000-8000-00000000000b',
  name: 'Leg day',
  title: 'Legs',
  durationMinutes: 90,
  allDay: false,
  color: 'blue',
  details: [],
  needs: ['Bench'],
}
const GEAR = {
  sections: [
    { seriesId: 's1', title: 'Leg day', items: [{ id: 'g1', name: 'Yoga mat' }] },
    { seriesId: 's2', title: 'Reading', items: [] },
  ],
  other: [{ id: 'g2', name: 'Desk' }],
}

/** The (app) layout supplies the main landmark the page renders into. */
async function renderPage(from?: string): Promise<void> {
  const searchParams = Promise.resolve(from === undefined ? {} : { from })
  render(<main>{await TemplatesPage({ searchParams })}</main>)
}

beforeEach(() => {
  getMyTemplatesMock.mockReset()
  getMyTemplatesMock.mockResolvedValue([LEG_DAY])
  getMyGearMock.mockReset()
  getMyGearMock.mockResolvedValue(GEAR)
  logError.mockClear()
  listProps.mockClear()
})

describe('TemplatesPage (#828)', () => {
  it('is titled Templates', () => {
    expect(metadata.title).toBe('Templates | Cybond')
  })

  it('heads the page Templates, with no back link on a visit from the sidebar', async () => {
    await renderPage()
    expect(screen.getByRole('heading', { level: 1, name: 'Templates' })).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByTestId('stagger-reveal')).toHaveClass('mx-auto', 'max-w-2xl')
  })

  it.each([
    ['me', 'Me', '/me'],
    ['calendar', 'Calendar', '/calendar'],
  ])('goes back where a known link came from (%s)', async (from, label, href) => {
    await renderPage(from)
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href)
  })

  it('shows no back link for an origin it does not know', async () => {
    await renderPage('https://example.test')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it("hands the list the session user's own templates, only the names of their gear and the four actions", async () => {
    await renderPage()
    expect(getMyTemplatesMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('listitem')).toHaveTextContent('Leg day')
    expect(listProps).toHaveBeenCalledWith({
      templates: [LEG_DAY],
      ownedGear: ['Yoga mat', 'Desk'],
      createTemplate,
      updateTemplate,
      renameTemplate,
      deleteTemplate,
    })
  })

  it('lists the templates without gear when the gear read fails', async () => {
    const error = new Error('down')
    getMyGearMock.mockRejectedValue(error)
    await renderPage()
    expect(screen.getByRole('listitem')).toHaveTextContent('Leg day')
    expect(listProps).toHaveBeenCalledWith(expect.objectContaining({ ownedGear: [] }))
    expect(logError).toHaveBeenCalledWith({ error }, 'templates gear read failed')
  })

  it('has no axe violations', async () => {
    await renderPage()
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
