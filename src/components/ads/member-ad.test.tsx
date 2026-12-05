import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemberAd } from './member-ad'

const authMock = vi.hoisted(() => vi.fn())
const envMock = vi.hoisted(
  (): {
    NEXT_PUBLIC_ADSENSE_SLOT_CYBOND?: string
    NEXT_PUBLIC_ADSENSE_DISABLED?: string
  } => ({}),
)

vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('@/env', () => ({ env: envMock }))
vi.mock('next/script', () => ({
  default: ({ src }: { readonly src?: string }) => <div data-testid="ad-loader" data-src={src} />,
}))

function sessionWith(plan: string | null): { user: { id: string; plan: string | null } } {
  return { user: { id: 'user-1', plan } }
}

async function renderMemberAd(): Promise<HTMLElement> {
  const { container } = render(<>{await MemberAd()}</>)
  return container
}

describe('MemberAd', () => {
  beforeEach(() => {
    window.adsbygoogle = []
    delete envMock.NEXT_PUBLIC_ADSENSE_SLOT_CYBOND
    delete envMock.NEXT_PUBLIC_ADSENSE_DISABLED
  })

  afterEach(() => {
    delete window.adsbygoogle
    authMock.mockReset()
  })

  it('shows the Cybond unit and its loader to a signed-in member with no plan', async () => {
    authMock.mockResolvedValue(sessionWith(null))
    const container = await renderMemberAd()
    expect(container.querySelector('ins.adsbygoogle')).toHaveAttribute('data-ad-slot', '2520849293')
    expect(screen.getByTestId('ad-loader')).toHaveAttribute(
      'data-src',
      expect.stringContaining('pagead2.googlesyndication.com'),
    )
  })

  it('uses the slot override when one is set', async () => {
    envMock.NEXT_PUBLIC_ADSENSE_SLOT_CYBOND = '1234567890'
    authMock.mockResolvedValue(sessionWith(null))
    const container = await renderMemberAd()
    expect(container.querySelector('ins.adsbygoogle')).toHaveAttribute('data-ad-slot', '1234567890')
  })

  it.each(['starter', 'growth', 'pro', 'comped'])(
    'renders nothing and loads no ad script on %s',
    async (plan) => {
      authMock.mockResolvedValue(sessionWith(plan))
      const container = await renderMemberAd()
      expect(container).toBeEmptyDOMElement()
      expect(screen.queryByTestId('ad-loader')).not.toBeInTheDocument()
      expect(window.adsbygoogle).toEqual([])
    },
  )

  it('renders nothing when signed out', async () => {
    authMock.mockResolvedValue(null as never)
    const container = await renderMemberAd()
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByTestId('ad-loader')).not.toBeInTheDocument()
  })

  it('renders nothing and loads no script when the kill switch is on', async () => {
    envMock.NEXT_PUBLIC_ADSENSE_DISABLED = '1'
    authMock.mockResolvedValue(sessionWith(null))
    const container = await renderMemberAd()
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByTestId('ad-loader')).not.toBeInTheDocument()
    expect(window.adsbygoogle).toEqual([])
  })

  it('still shows the unit when the kill switch is set to anything but 1', async () => {
    envMock.NEXT_PUBLIC_ADSENSE_DISABLED = '0'
    authMock.mockResolvedValue(sessionWith(null))
    const container = await renderMemberAd()
    expect(container.querySelector('ins.adsbygoogle')).toBeInTheDocument()
  })
})
