import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTemplate } from '@/server/actions/event-templates'
import BrowseTemplatesPage, { metadata } from './page'

const getMyGearNamesMock = vi.hoisted(() => vi.fn())
const logError = vi.hoisted(() => vi.fn())
const browserProps = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})
vi.mock('@/server/queries/gear', () => ({ getMyGearNames: () => getMyGearNamesMock() }))
vi.mock('@/lib/logger', () => ({ logger: { error: logError } }))
vi.mock('@/server/actions/event-templates', () => ({ createTemplate: vi.fn() }))
// The real StaggerReveal animates (motion), which happy-dom cancels after the test.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  StaggerReveal: ({ children }: { readonly children: React.ReactNode }) => <div>{children}</div>,
}))
// The browser has its own suite; here it only shows what the page handed it.
vi.mock('@/components/templates/official-template-browser', () => ({
  OfficialTemplateBrowser: (props: { readonly ownedGear: readonly string[] }) => {
    browserProps(props)
    return <p>{`Gear: ${props.ownedGear.join(', ')}`}</p>
  },
}))

beforeEach(() => {
  getMyGearNamesMock.mockReset().mockResolvedValue(['Yoga mat'])
  logError.mockReset()
  browserProps.mockReset()
})

describe('BrowseTemplatesPage', () => {
  it('has its title, heading and the way back to Templates', async () => {
    render(await BrowseTemplatesPage())
    expect(metadata.title).toBe('Browse templates | Cybond')
    expect(screen.getByRole('heading', { level: 1, name: 'Browse templates' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Templates' })).toHaveAttribute('href', '/templates')
  })

  it('hands down the person’s gear names and the existing create action', async () => {
    render(await BrowseTemplatesPage())
    expect(screen.getByText('Gear: Yoga mat')).toBeInTheDocument()
    expect(browserProps.mock.lastCall?.[0]).toEqual({ ownedGear: ['Yoga mat'], createTemplate })
  })

  it('marks nothing when the gear read fails', async () => {
    const error = new Error('db down')
    getMyGearNamesMock.mockRejectedValue(error)
    render(await BrowseTemplatesPage())
    expect(browserProps.mock.lastCall?.[0]).toMatchObject({ ownedGear: [] })
    expect(logError).toHaveBeenCalledWith({ error }, 'browse templates gear read failed')
  })

  // The read asks for the request's headers, which throws this during `next build`.
  it('passes on the error Next.js throws to mark the page dynamic', async () => {
    const error = Object.assign(new Error('Dynamic server usage'), {
      digest: 'DYNAMIC_SERVER_USAGE',
    })
    getMyGearNamesMock.mockRejectedValue(error)
    await expect(BrowseTemplatesPage()).rejects.toBe(error)
    expect(logError).not.toHaveBeenCalled()
  })
})
