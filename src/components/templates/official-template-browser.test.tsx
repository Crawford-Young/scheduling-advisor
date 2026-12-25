import * as React from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TEMPLATE_CAP_ERROR, createTemplateSchema } from '@/lib/event-templates'
import { OFFICIAL_TEMPLATES, OFFICIAL_TEMPLATE_GROUPS } from '@/lib/official-templates'
import { toast } from '@/lib/ui'
import { OfficialTemplateBrowser } from './official-template-browser'

const noticeActionErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/action-error-notice', () => ({ noticeActionError: noticeActionErrorMock }))

const refreshMock = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }))

const AXE_TIMEOUT_MS = 30_000
const DUMBBELL = 'Dumbbell full body'
const FAILURE = 'Could not save. Try again.'
const SAVED = 'Saved to your templates.'
const SAVED_ROW = {
  id: 't1',
  name: DUMBBELL,
  title: 'Full-body strength',
  durationMinutes: 45,
  allDay: false,
  color: 'green',
  details: [],
  needs: ['Dumbbells'],
}

const createTemplate = vi.fn()

function renderBrowser(ownedGear: readonly string[] = []): ReturnType<typeof render> {
  return render(<OfficialTemplateBrowser ownedGear={ownedGear} createTemplate={createTemplate} />)
}

async function openPreview(name = DUMBBELL): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: `Preview ${name}` }))
  return screen.getByRole('dialog', { name })
}

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: /^Sav/ })
}

function row(name: string): HTMLElement {
  const item = screen.getByRole('button', { name: `Preview ${name}` }).closest('li')
  if (item === null) throw new Error(`No row for ${name}`)
  return item
}

beforeEach(() => {
  createTemplate.mockReset().mockResolvedValue({ data: SAVED_ROW })
  noticeActionErrorMock.mockReset().mockReturnValue(false)
  refreshMock.mockReset()
})

afterEach(() => {
  document.documentElement.classList.remove('dark')
  vi.restoreAllMocks()
})

describe('OfficialTemplateBrowser: the list', () => {
  it('lists every template under its group heading', () => {
    renderBrowser()
    for (const group of OFFICIAL_TEMPLATE_GROUPS) {
      const list = screen.getByRole('list', { name: group })
      const names = OFFICIAL_TEMPLATES.filter((t) => t.group === group).map((t) => t.name)
      expect(within(list).getAllByRole('listitem')).toHaveLength(names.length)
      for (const name of names) expect(within(list).getByText(name)).toBeInTheDocument()
      expect(screen.getByRole('heading', { level: 2, name: group })).toBeInTheDocument()
    }
  })

  it('says each one’s length and what is inside', () => {
    renderBrowser()
    expect(row(DUMBBELL)).toHaveTextContent('45 min · 1 checklist, 1 note')
    expect(row('Team meeting')).toHaveTextContent('1 h · 1 checklist')
    expect(row('Reading time')).toHaveTextContent('30 min · 1 note')
    expect(row('Birthday')).toHaveTextContent('All day · 1 checklist')
  })

  it('marks missing gear only for a person who lists gear and lacks it', () => {
    const { unmount } = renderBrowser([])
    expect(screen.queryByText(/^Needs:/)).toBeNull()
    unmount()
    renderBrowser(['yoga mat'])
    expect(row(DUMBBELL)).toHaveTextContent('Needs: Dumbbells')
    expect(row('Treadmill intervals')).toHaveTextContent('Needs: Treadmill')
    expect(within(row('Full-body stretch')).queryByText(/^Needs:/)).toBeNull()
  })
})

describe('OfficialTemplateBrowser: search', () => {
  it('filters by what is inside a template and drops empty groups', async () => {
    renderBrowser()
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search templates' }), 'passport')
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Pack for a trip')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Work' })).toBeNull()
  })

  it('announces that nothing was found, in a region that was there before', async () => {
    renderBrowser()
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    const search = screen.getByRole('searchbox', { name: 'Search templates' })
    await userEvent.type(search, 'zzz')
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('No templates found')
    expect(screen.queryByRole('listitem')).toBeNull()
    await userEvent.clear(search)
    expect(status).toBeEmptyDOMElement()
    expect(screen.getAllByRole('listitem')).toHaveLength(OFFICIAL_TEMPLATES.length)
  })
})

describe('OfficialTemplateBrowser: search count', () => {
  it('says how many templates a search leaves, and nothing for a blank one', async () => {
    renderBrowser()
    const status = screen.getByRole('status')
    const search = screen.getByRole('searchbox', { name: 'Search templates' })
    await userEvent.type(search, 'passport')
    expect(status).toHaveTextContent(/^1 template found$/)
    await userEvent.clear(search)
    await userEvent.type(search, 'fitness')
    const found = screen.getAllByRole('listitem').length
    expect(found).toBeGreaterThan(1)
    expect(status).toHaveTextContent(new RegExp(`^${found} templates found$`))
    await userEvent.clear(search)
    await userEvent.type(search, ' ')
    expect(status).toBeEmptyDOMElement()
  })
})

describe('OfficialTemplateBrowser: preview', () => {
  it('opens with focus on Close', async () => {
    renderBrowser()
    const dialog = await openPreview()
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus()
  })

  it('shows everything the template adds, and where Use goes', async () => {
    renderBrowser(['Yoga mat'])
    const dialog = await openPreview()
    expect(dialog).toHaveTextContent('Full-body strength · 45 min · Green')
    expect(dialog).toHaveTextContent('Needs: Dumbbells')
    const template = OFFICIAL_TEMPLATES.find((t) => t.name === DUMBBELL)
    for (const block of template?.build() ?? []) {
      if (block.kind === 'note') expect(within(dialog).getByText(block.text)).toBeInTheDocument()
      else {
        const list = within(dialog).getByRole('list', { name: block.label })
        expect(within(list).getAllByRole('listitem')).toHaveLength(block.items.length)
        for (const item of block.items) expect(list).toHaveTextContent(item.text)
      }
    }
    expect(within(dialog).getByRole('link', { name: 'Use' })).toHaveAttribute(
      'href',
      '/calendar?template=dumbbell-full-body',
    )
  })

  it('shows no gear line for a person who lists no gear', async () => {
    renderBrowser()
    expect(within(await openPreview()).queryByText(/^Needs:/)).toBeNull()
  })

  it.each([
    ['its Close button', () => userEvent.click(screen.getByRole('button', { name: 'Close' }))],
    ['Escape', () => userEvent.keyboard('{Escape}')],
  ])('closes on %s and gives focus back to its Preview button', async (_how, close) => {
    renderBrowser()
    await openPreview()
    await close()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: `Preview ${DUMBBELL}` })).toHaveFocus()
  })
})

describe('OfficialTemplateBrowser: save', () => {
  it('sends a valid template and says it was saved', async () => {
    renderBrowser()
    const dialog = await openPreview()
    const status = within(dialog).getByRole('status')
    expect(status).toBeEmptyDOMElement()
    await userEvent.click(saveButton(dialog))
    await waitFor(() => expect(status).toHaveTextContent(SAVED))
    expect(createTemplate).toHaveBeenCalledOnce()
    const sent = createTemplateSchema.parse(createTemplate.mock.calls[0]?.[0])
    expect(sent).toMatchObject({
      name: DUMBBELL,
      title: 'Full-body strength',
      durationMinutes: 45,
      allDay: false,
      color: 'green',
      needs: ['Dumbbells'],
    })
    expect(sent.details.map((block) => block.kind)).toEqual(['checklist', 'note'])
    expect(sent.details.every((block) => 'shared' in block && !block.shared)).toBe(true)
  })

  it('sends one save for a double press, and none after it saved', async () => {
    let answer: (result: unknown) => void = () => {}
    createTemplate.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    renderBrowser()
    const dialog = await openPreview()
    await userEvent.dblClick(saveButton(dialog))
    expect(saveButton(dialog)).toHaveTextContent('Saving…')
    expect(saveButton(dialog)).toHaveAttribute('aria-disabled', 'true')
    await act(async () => answer({ data: SAVED_ROW }))
    expect(saveButton(dialog)).toHaveTextContent('Saved')
    await userEvent.click(saveButton(dialog))
    expect(createTemplate).toHaveBeenCalledOnce()
  })

  it.each([
    [{ error: TEMPLATE_CAP_ERROR, code: 'cap' }, TEMPLATE_CAP_ERROR],
    [{ error: 'Something internal', code: 'failed' }, FAILURE],
    [{ error: 'Unauthorized', code: 'unauthorized' }, FAILURE],
  ])('says why %j refused the save, and can be tried again', async (result, text) => {
    createTemplate.mockResolvedValueOnce(result)
    renderBrowser()
    const dialog = await openPreview()
    await userEvent.click(saveButton(dialog))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(text))
    await userEvent.click(saveButton(dialog))
    await waitFor(() => expect(within(dialog).getByRole('status')).toHaveTextContent(SAVED))
    expect(within(dialog).getByRole('alert')).toBeEmptyDOMElement()
  })

  it('says a thrown save failed, unless the shared notice already spoke', async () => {
    createTemplate.mockRejectedValue(new Error('offline'))
    renderBrowser()
    const dialog = await openPreview()
    await userEvent.click(saveButton(dialog))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(FAILURE))
    noticeActionErrorMock.mockReturnValue(true)
    await userEvent.click(saveButton(dialog))
    await waitFor(() => expect(noticeActionErrorMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(saveButton(dialog)).toHaveTextContent('Save to my templates'))
    expect(within(dialog).getByRole('alert')).toBeEmptyDOMElement()
  })

  it.each([
    [{ data: SAVED_ROW }, 'success', `Saved ${DUMBBELL} to your templates.`],
    [{ error: TEMPLATE_CAP_ERROR, code: 'cap' }, 'error', TEMPLATE_CAP_ERROR],
  ] as const)('answered after the preview closed, %j is a toast', async (result, kind, text) => {
    const shown = vi.spyOn(toast, kind).mockReturnValue('id')
    let answer: (value: unknown) => void = () => {}
    createTemplate.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(
      <React.StrictMode>
        <OfficialTemplateBrowser ownedGear={[]} createTemplate={createTemplate} />
      </React.StrictMode>,
    )
    const dialog = await openPreview()
    await userEvent.click(saveButton(dialog))
    await userEvent.keyboard('{Escape}')
    await act(async () => answer(result))
    expect(shown).toHaveBeenCalledExactlyOnceWith(text)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('opened again, still says it is saving, then saved, and sends no second copy', async () => {
    let answer: (result: unknown) => void = () => {}
    createTemplate.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    renderBrowser()
    await userEvent.click(saveButton(await openPreview()))
    await userEvent.keyboard('{Escape}')
    const again = await openPreview()
    expect(saveButton(again)).toHaveTextContent('Saving…')
    await userEvent.click(saveButton(again))
    await act(async () => answer({ data: SAVED_ROW }))
    expect(within(again).getByRole('status')).toHaveTextContent(SAVED)
    await userEvent.keyboard('{Escape}')
    const third = await openPreview()
    expect(saveButton(third)).toHaveTextContent('Saved')
    await userEvent.click(saveButton(third))
    expect(createTemplate).toHaveBeenCalledOnce()
  })

  it('taken away by a search and brought back, sends no second copy', async () => {
    const shown = vi.spyOn(toast, 'success').mockReturnValue('id')
    let answer: (result: unknown) => void = () => {}
    createTemplate.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    renderBrowser()
    const search = screen.getByRole('searchbox', { name: 'Search templates' })
    await userEvent.click(saveButton(await openPreview()))
    await userEvent.keyboard('{Escape}')
    await userEvent.type(search, 'passport')
    expect(screen.queryByRole('button', { name: `Preview ${DUMBBELL}` })).toBeNull()
    await userEvent.clear(search)
    expect(saveButton(await openPreview())).toHaveTextContent('Saving…')
    await userEvent.keyboard('{Escape}')
    await userEvent.type(search, 'passport')
    await act(async () => answer({ data: SAVED_ROW }))
    expect(shown).toHaveBeenCalledOnce()
    expect(refreshMock).not.toHaveBeenCalled()
    await userEvent.clear(search)
    const again = await openPreview()
    expect(saveButton(again)).toHaveTextContent('Saved')
    await userEvent.click(saveButton(again))
    expect(createTemplate).toHaveBeenCalledOnce()
  })

  it('opened again after a failure, starts clean', async () => {
    createTemplate.mockResolvedValue({ error: TEMPLATE_CAP_ERROR, code: 'cap' })
    renderBrowser()
    const dialog = await openPreview()
    await userEvent.click(saveButton(dialog))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(/./))
    await userEvent.keyboard('{Escape}')
    const again = await openPreview()
    expect(within(again).getByRole('alert')).toBeEmptyDOMElement()
    expect(saveButton(again)).toHaveTextContent('Save to my templates')
  })

  it('saved after the page was left, says so and refreshes the page gone to', async () => {
    const shown = vi.spyOn(toast, 'success').mockReturnValue('id')
    let answer: (result: unknown) => void = () => {}
    createTemplate.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { unmount } = renderBrowser()
    await userEvent.click(saveButton(await openPreview()))
    unmount()
    await act(async () => answer({ data: SAVED_ROW }))
    expect(shown).toHaveBeenCalledExactlyOnceWith(`Saved ${DUMBBELL} to your templates.`)
    expect(refreshMock).toHaveBeenCalledOnce()
  })
})

describe('OfficialTemplateBrowser: accessibility', () => {
  it.each(['light', 'dark'])(
    'has no axe violations in the %s theme, listed, empty and previewed',
    async (theme) => {
      document.documentElement.classList.toggle('dark', theme === 'dark')
      const { container } = renderBrowser(['Yoga mat'])
      expect(await axe(container)).toHaveNoViolations()
      expect(await axe(await openPreview())).toHaveNoViolations()
      await userEvent.keyboard('{Escape}')
      await userEvent.type(screen.getByRole('searchbox'), 'zzz')
      expect(await axe(container)).toHaveNoViolations()
    },
    AXE_TIMEOUT_MS,
  )
})
