import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const actions = vi.hoisted(() => ({
  addSiteRule: vi.fn(),
  saveSiteRuleChanges: vi.fn(),
  removeSiteRule: vi.fn(),
}))
vi.mock('@/server/actions/site-blocking', () => actions)
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh }),
}))
const noticeActionError = vi.hoisted(() => vi.fn<(error: unknown) => boolean>(() => false))
vi.mock('@/lib/action-error-notice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/action-error-notice')>()),
  noticeActionError,
}))

import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { NOTHING_SAVED } from '@/lib/refusals'
import {
  MAX_RULE_TITLES,
  RULE_TITLES_CAP_ERROR,
  RULE_TITLE_EMPTY_ERROR,
  SITE_CAP_ERROR,
  SITE_DUPLICATE_ERROR,
  SITE_EMPTY_ERROR,
  SITE_INVALID_ERROR,
  type SiteRule,
} from '@/lib/site-blocking'
import { SiteBlockingSection } from './site-blocking-section'

const NEWS: SiteRule = { id: 'rule-n', domain: 'news.example', titles: [] }
const VIDEO: SiteRule = { id: 'rule-v', domain: 'video.example', titles: ['Gym', 'Lunch'] }
const RULES = [NEWS, VIDEO]
const SAVE_FAILURE = 'Could not save. Try again.'

function show(rules: readonly SiteRule[] = RULES): ReturnType<typeof render> {
  return render(<SiteBlockingSection rules={rules} seriesTitles={['Gym', 'Deep work']} />)
}

const section = (): HTMLElement => screen.getByRole('region', { name: 'Site blocking' })
const site = (): HTMLElement => screen.getByRole('textbox', { name: 'Site' })
const title = (): HTMLElement => screen.getByRole('combobox', { name: 'Open during' })
const button = (name: string): HTMLElement => screen.getByRole('button', { name })
const click = (name: string): boolean => fireEvent.click(button(name))
const type = (field: HTMLElement, value: string): boolean =>
  fireEvent.change(field, { target: { value } })

async function openAdd(): Promise<HTMLElement> {
  click('Add site')
  return screen.findByRole('dialog', { name: 'Add site' })
}

async function openEdit(domain: string): Promise<HTMLElement> {
  click(`Edit ${domain}`)
  return screen.findByRole('dialog', { name: 'Edit site' })
}

async function save(): Promise<void> {
  await act(async () => {
    click('Save site')
  })
}

/** Radix listens for a press outside only from the tick after the dialog opened. */
const outsideReady = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

function pressOutside(): void {
  fireEvent.pointerDown(document.body)
  fireEvent.click(document.body)
}

async function remove(domain: string): Promise<void> {
  click(`Remove ${domain}`)
  const dialog = await screen.findByRole('alertdialog')
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  noticeActionError.mockReturnValue(false)
  actions.removeSiteRule.mockResolvedValue({ data: { id: 'x' } })
})

afterEach(() => {
  document.documentElement.className = ''
})

describe('the list', () => {
  it('shows each site with the events it is open during', () => {
    show()
    const [first, second] = within(section()).getAllByRole('listitem')
    expect(first).toHaveTextContent('news.example')
    expect(first).toHaveTextContent('Always blocked')
    expect(second).toHaveTextContent('video.example')
    expect(second).toHaveTextContent('Open during Gym, Lunch')
  })

  it('says what to do when it is empty', () => {
    show([])
    expect(section()).toHaveTextContent('No sites are blocked.')
    expect(within(section()).queryByRole('listitem')).toBeNull()
  })

  it('takes a newer read of the page', () => {
    const { rerender } = show()
    rerender(<SiteBlockingSection rules={[VIDEO]} seriesTitles={[]} />)
    expect(screen.queryByText('news.example')).toBeNull()
  })
})

describe('adding a site', () => {
  it('saves the site with its titles and lists it in order', async () => {
    const saved = { id: 'rule-s', domain: 'social.example', titles: ['Deep work', 'Walk'] }
    actions.addSiteRule.mockResolvedValue({ data: saved })
    show()
    await openAdd()
    type(site(), 'https://www.Social.example/feed')
    type(title(), ' Deep work ')
    click('Add event title')
    expect(title()).toHaveValue('')
    expect(title()).toHaveFocus()
    // Typed but not added yet: part of what is being saved.
    type(title(), 'Walk')
    await save()
    expect(actions.addSiteRule).toHaveBeenCalledExactlyOnceWith({
      site: 'https://www.Social.example/feed',
      titles: ['Deep work', 'Walk'],
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const listed = within(section()).getAllByRole('listitem')
    expect(listed.map((row) => row.querySelector('span')!.textContent)).toEqual([
      'news.example',
      'social.example',
      'video.example',
    ])
    expect(within(section()).getByRole('status')).toHaveTextContent('Added social.example')
  })

  it('offers the titles of the person’s series', async () => {
    show()
    await openAdd()
    const list = document.getElementById(title().getAttribute('list')!)!
    expect([...list.querySelectorAll('option')].map((option) => option.value)).toEqual([
      'Gym',
      'Deep work',
    ])
  })

  it('starts empty each time it opens', async () => {
    show()
    await openAdd()
    type(site(), 'left.example')
    click('Cancel')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openAdd()
    expect(site()).toHaveValue('')
  })

  it.each([
    ['', SITE_EMPTY_ERROR],
    ['localhost', SITE_INVALID_ERROR],
  ])('refuses the site "%s" at its field, sending nothing', async (value, error) => {
    show()
    await openAdd()
    type(site(), value)
    await save()
    expect(site()).toHaveAccessibleDescription(error)
    expect(site()).toBeInvalid()
    expect(site()).toHaveFocus()
    expect(actions.addSiteRule).not.toHaveBeenCalled()
    type(site(), 'fine.example')
    expect(site()).not.toBeInvalid()
  })

  it('reads the page again for a site already listed, so the list shows it', async () => {
    actions.addSiteRule.mockResolvedValue({ error: SITE_DUPLICATE_ERROR, code: 'duplicate' })
    show()
    await openAdd()
    type(site(), 'news.example')
    await save()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('shows a site already listed at its field', async () => {
    actions.addSiteRule.mockResolvedValue({ error: SITE_DUPLICATE_ERROR, code: 'duplicate' })
    show()
    await openAdd()
    type(site(), 'news.example')
    await save()
    expect(site()).toHaveAccessibleDescription(SITE_DUPLICATE_ERROR)
    expect(site()).toHaveFocus()
  })

  it.each([
    ['cap', SITE_CAP_ERROR, SITE_CAP_ERROR],
    ['not_found', 'This site is no longer on your list', 'This site is no longer on your list'],
    ['unsaved', NOTHING_SAVED, NOTHING_SAVED],
    ['rate_limited', 'Too many requests', SAVE_FAILURE],
    ['unauthorized', 'internal words', SAVE_FAILURE],
  ])('says why a save was refused (%s), and lets it be sent again', async (code, error, shown) => {
    actions.addSiteRule.mockResolvedValue({ error, code })
    show()
    const dialog = await openAdd()
    type(site(), 'fine.example')
    await save()
    expect(within(dialog).getByRole('alert')).toHaveTextContent(shown)
    expect(site()).toHaveValue('fine.example')
    await save()
    expect(actions.addSiteRule).toHaveBeenCalledTimes(2)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('sends one save at a time', async () => {
    let answer: (value: unknown) => void = () => undefined
    actions.addSiteRule.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    show()
    const dialog = await openAdd()
    type(site(), 'fine.example')
    const form = dialog.querySelector('form') ?? dialog.closest('form')!
    fireEvent.submit(form)
    fireEvent.submit(form)
    await waitFor(() => expect(actions.addSiteRule).toHaveBeenCalled())
    expect(actions.addSiteRule).toHaveBeenCalledTimes(1)
    await act(async () => answer({ data: { id: 'f', domain: 'fine.example', titles: [] } }))
  })

  it.each([
    [
      'no answer came',
      () => actions.addSiteRule.mockRejectedValue(new TypeError('Failed to fetch')),
    ],
    [
      'the write answered that it failed',
      () => actions.addSiteRule.mockResolvedValue({ error: 'x', code: 'failed' }),
    ],
  ])('keeps the typed site and adds nothing more when %s', async (_name, arrange) => {
    arrange()
    show()
    const dialog = await openAdd()
    type(site(), 'fine.example')
    await save()
    expect(within(dialog).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    await save()
    expect(actions.addSiteRule).toHaveBeenCalledOnce()
    expect(site()).toHaveValue('fine.example')
    // Another site can still be added: one already on the list is refused, never doubled.
    click('Cancel')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openAdd()
    expect(button('Save site')).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('takes another add after one was turned away signed out', async () => {
    actions.addSiteRule.mockRejectedValue(new Error(SIGNED_OUT_ACTION_MESSAGE))
    noticeActionError.mockReturnValue(true)
    show()
    const dialog = await openAdd()
    type(site(), 'fine.example')
    await save()
    expect(within(dialog).getByRole('alert')).toBeEmptyDOMElement()
    await save()
    expect(actions.addSiteRule).toHaveBeenCalledTimes(2)
  })
})

describe('the titles of a site', () => {
  it('adds on Enter, says so, and leaves the dialog open', async () => {
    show()
    const dialog = await openAdd()
    type(title(), 'Walk')
    expect(fireEvent.keyDown(title(), { key: 'Enter' })).toBe(false)
    expect(button('Remove title Walk')).toBeVisible()
    expect(within(dialog).getByRole('status')).toHaveTextContent('Added Walk')
    expect(actions.addSiteRule).not.toHaveBeenCalled()
  })

  it('lets Enter save when nothing is typed, and ignores a held or composing Enter', async () => {
    show()
    await openAdd()
    expect(fireEvent.keyDown(title(), { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(title(), { key: 'Enter', repeat: true })).toBe(false)
    type(title(), 'Walk')
    expect(fireEvent.keyDown(title(), { key: 'a' })).toBe(true)
    expect(fireEvent.keyDown(title(), { key: 'Enter', isComposing: true })).toBe(true)
    expect(screen.queryByRole('button', { name: 'Remove title Walk' })).toBeNull()
  })

  it('lists a title once, whatever its case', async () => {
    show()
    const dialog = await openEdit('video.example')
    type(title(), ' GYM ')
    click('Add event title')
    expect(within(dialog).getAllByRole('button', { name: /^Remove title/ })).toHaveLength(2)
    expect(within(dialog).getByRole('status')).toBeEmptyDOMElement()
  })

  it('takes one off and returns focus to the field', async () => {
    show()
    await openEdit('video.example')
    click('Remove title Gym')
    expect(screen.queryByRole('button', { name: 'Remove title Gym' })).toBeNull()
    expect(title()).toHaveFocus()
  })

  it('refuses an empty title at the field', async () => {
    show()
    await openAdd()
    click('Add event title')
    expect(title()).toBeInvalid()
    expect(title()).toHaveAccessibleDescription(expect.stringContaining(RULE_TITLE_EMPTY_ERROR))
    type(title(), 'W')
    expect(title()).not.toBeInvalid()
  })

  it('refuses one past the cap, on Add and on Save', async () => {
    const titles = Array.from({ length: MAX_RULE_TITLES }, (_, index) => `Title ${index}`)
    show([{ ...VIDEO, titles }])
    await openEdit('video.example')
    type(title(), 'One more')
    await save()
    expect(title()).toHaveAccessibleDescription(expect.stringContaining(RULE_TITLES_CAP_ERROR))
    expect(title()).toHaveFocus()
    expect(actions.saveSiteRuleChanges).not.toHaveBeenCalled()
  })
})

describe('editing a site', () => {
  it('starts from what is saved, and saves the change to that rule', async () => {
    const saved = { ...VIDEO, domain: 'clips.example', titles: ['Lunch'] }
    actions.saveSiteRuleChanges.mockResolvedValue({ data: saved })
    show()
    await openEdit('video.example')
    expect(site()).toHaveValue('video.example')
    click('Remove title Gym')
    type(site(), 'clips.example')
    await save()
    expect(actions.saveSiteRuleChanges).toHaveBeenCalledExactlyOnceWith({
      id: VIDEO.id,
      site: 'clips.example',
      titles: { added: [], removed: ['Gym'] },
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const [first] = within(section()).getAllByRole('listitem')
    expect(first).toHaveTextContent('clips.example')
    expect(first).toHaveTextContent('Open during Lunch')
    expect(screen.queryByText('video.example')).toBeNull()
    expect(within(section()).getByRole('status')).toHaveTextContent('Saved clips.example')
  })

  it('sends only the site when only that was changed, and shows the titles stored', async () => {
    const stored = { ...VIDEO, domain: 'clips.example', titles: ['Gym', 'Lunch', 'Study'] }
    actions.saveSiteRuleChanges.mockResolvedValue({ data: stored })
    show()
    await openEdit('video.example')
    type(site(), 'clips.example')
    await save()
    expect(actions.saveSiteRuleChanges).toHaveBeenCalledExactlyOnceWith({
      id: VIDEO.id,
      site: 'clips.example',
    })
    expect(section()).toHaveTextContent('Open during Gym, Lunch, Study')
    await openEdit('clips.example')
    expect(button('Remove title Study')).toBeVisible()
  })

  it.each([
    [
      'no answer came',
      () => actions.saveSiteRuleChanges.mockRejectedValue(new TypeError('Failed to fetch')),
    ],
    [
      'the write answered that it failed',
      () => actions.saveSiteRuleChanges.mockResolvedValue({ error: 'x', code: 'failed' }),
    ],
  ])('keeps what was typed and sends nothing more when %s', async (_name, arrange) => {
    arrange()
    const { rerender } = show()
    let dialog = await openEdit('video.example')
    type(site(), 'clips.example')
    type(title(), 'Walk')
    await save()
    expect(within(dialog).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    expect(within(dialog).getByRole('button', { name: 'Reload' })).toBeVisible()
    expect(button('Save site')).toBeEnabled()
    expect(button('Save site')).toHaveAttribute('aria-disabled', 'true')
    await save()
    fireEvent.submit(dialog.querySelector('form')!)
    expect(actions.saveSiteRuleChanges).toHaveBeenCalledOnce()
    expect(site()).toHaveValue('clips.example')
    expect(title()).toHaveValue('Walk')
    expect(await axe(dialog)).toHaveNoViolations()

    // Neither a later read of the page nor opening it again ends it; another site saves.
    rerender(<SiteBlockingSection rules={[NEWS, { ...VIDEO }]} seriesTitles={[]} />)
    click('Cancel')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    dialog = await openEdit('video.example')
    expect(within(dialog).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    click('Cancel')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openEdit('news.example')
    expect(button('Save site')).not.toHaveAttribute('aria-disabled', 'true')
  })

  it.each([
    [
      'refused',
      () => actions.saveSiteRuleChanges.mockResolvedValue({ error: 'x', code: 'rate_limited' }),
    ],
    [
      'turned away signed out',
      () => actions.saveSiteRuleChanges.mockRejectedValue(new Error(SIGNED_OUT_ACTION_MESSAGE)),
    ],
  ])('takes another save after one was %s', async (_name, arrange) => {
    arrange()
    show()
    await openEdit('video.example')
    await save()
    await save()
    expect(actions.saveSiteRuleChanges).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull()
  })

  it.each([
    ['Escape', (dialog: HTMLElement) => fireEvent.keyDown(dialog, { key: 'Escape' })],
    ['a click outside', () => pressOutside()],
  ])('stays open on %s while a save is out, then says what it can', async (_name, leave) => {
    let fail: (error: Error) => void = () => undefined
    actions.saveSiteRuleChanges.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    show()
    const dialog = await openEdit('video.example')
    await outsideReady()
    await save()
    leave(dialog)
    expect(screen.getByRole('dialog', { name: 'Edit site' })).toBeVisible()
    await act(async () => fail(new TypeError('Failed to fetch')))
    expect(within(dialog).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    // Once the save has settled the same way out closes it.
    leave(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('a save answered after its dialog closed updates the list and leaves the next dialog be', async () => {
    let answer: (value: unknown) => void = () => undefined
    let fail: (error: Error) => void = () => undefined
    actions.saveSiteRuleChanges.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    actions.removeSiteRule.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    show()
    await remove('video.example')
    await openEdit('video.example')
    await save()
    // The one way out during a save: the site's own removal got no clear answer.
    await act(async () => fail(new TypeError('Failed to fetch')))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openEdit('news.example')
    type(site(), 'typed.example')
    await act(async () => answer({ data: { ...VIDEO, titles: [] } }))
    expect(screen.getByRole('dialog', { name: 'Edit site' })).toBeVisible()
    expect(site()).toHaveValue('typed.example')
  })
})

describe('removing a site', () => {
  it('asks first, then removes it and moves focus to the next site', async () => {
    show()
    click('Remove news.example')
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove news.example?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(actions.removeSiteRule).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    await remove('news.example')
    expect(actions.removeSiteRule).toHaveBeenCalledExactlyOnceWith({ id: NEWS.id })
    expect(within(section()).getAllByRole('listitem')).toHaveLength(1)
    expect(within(section()).getByRole('status')).toHaveTextContent('Removed news.example')
    await waitFor(() => expect(button('Edit video.example')).toHaveFocus())
  })

  it('moves focus to the one before the last site, then to the empty list', async () => {
    show()
    await remove('video.example')
    await waitFor(() => expect(button('Edit news.example')).toHaveFocus())
    await remove('news.example')
    await waitFor(() => expect(document.activeElement).toHaveTextContent('No sites are blocked.'))
  })

  it('keeps the site and says so after a refusal, and can be sent again', async () => {
    actions.removeSiteRule.mockResolvedValue({ error: NOTHING_SAVED, code: 'unsaved' })
    show()
    await remove('news.example')
    expect(within(section()).getByRole('alert')).toHaveTextContent('Could not remove. Try again.')
    expect(within(section()).getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull()
    await remove('news.example')
    expect(actions.removeSiteRule).toHaveBeenCalledTimes(2)
  })

  it.each([
    [
      'no answer came',
      () => actions.removeSiteRule.mockRejectedValueOnce(new TypeError('Failed to fetch')),
    ],
    [
      'the delete answered that it failed',
      () => actions.removeSiteRule.mockResolvedValueOnce({ error: 'x', code: 'failed' }),
    ],
  ])('says in the row that it cannot tell, until a reload, when %s', async (_name, arrange) => {
    arrange()
    const { container, rerender } = show()
    await remove('news.example')
    const row = screen.getByText('news.example').closest('li')!
    const alert = within(row).getByRole('alert')
    expect(alert).toHaveTextContent("We couldn't tell if this was removed. Reload to see.")
    expect(within(alert).getByRole('button', { name: 'Reload' })).toBeVisible()
    expect(within(section()).getAllByRole('alert')).toHaveLength(1)

    // A newer read of the page leaves it standing, and the row sends nothing more.
    rerender(<SiteBlockingSection rules={[{ ...NEWS }, VIDEO]} seriesTitles={[]} />)
    for (const name of ['Edit news.example', 'Remove news.example']) {
      expect(button(name)).toHaveAttribute('aria-disabled', 'true')
      click(name)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('alertdialog')).toBeNull()
    }
    expect(await axe(container)).toHaveNoViolations()

    // Another site stays usable.
    await remove('video.example')
    expect(actions.removeSiteRule).toHaveBeenLastCalledWith({ id: VIDEO.id })
    expect(screen.queryByText('video.example')).toBeNull()
  })

  it('sends nothing from a confirmation left open when the answer was lost', async () => {
    let fail: (error: Error) => void = () => undefined
    actions.removeSiteRule.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    show()
    await remove('news.example')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    click('Remove news.example')
    const dialog = await screen.findByRole('alertdialog')
    await act(async () => fail(new TypeError('Failed to fetch')))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    expect(actions.removeSiteRule).toHaveBeenCalledOnce()
  })

  it('leaves another site’s open dialog and its typed text be when the answer is lost', async () => {
    let fail: (error: Error) => void = () => undefined
    actions.removeSiteRule.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    show()
    await remove('news.example')
    await openEdit('video.example')
    type(site(), 'typed.example')
    await act(async () => fail(new TypeError('Failed to fetch')))
    expect(screen.getByRole('dialog', { name: 'Edit site' })).toBeVisible()
    expect(site()).toHaveValue('typed.example')
  })

  it('says nothing more when a notice already did', async () => {
    actions.removeSiteRule.mockRejectedValue(new Error(SIGNED_OUT_ACTION_MESSAGE))
    noticeActionError.mockReturnValue(true)
    show()
    await remove('news.example')
    expect(noticeActionError).toHaveBeenCalledOnce()
    expect(within(section()).queryByRole('alert')).toBeNull()
    expect(within(section()).getAllByRole('listitem')).toHaveLength(2)
    expect(button('Remove news.example')).not.toHaveAttribute('aria-disabled', 'true')
  })
})

describe('accessibility', () => {
  it.each(['dark', 'light'])(
    'has no axe violations in %s, listed, empty or open',
    async (theme) => {
      document.documentElement.className = theme
      const { container, unmount } = show([])
      expect(await axe(container)).toHaveNoViolations()
      unmount()
      const listed = show()
      expect(await axe(listed.container)).toHaveNoViolations()
      const dialog = await openEdit('video.example')
      expect(await axe(dialog)).toHaveNoViolations()
    },
  )
})
