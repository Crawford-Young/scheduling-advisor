import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SiteAnalytics } from './site-analytics'

type BeforeSend = (event: { readonly type: string; readonly url: string }) => unknown
const given = vi.hoisted(() => ({ beforeSend: [] as unknown[] }))
const take = (props: { readonly beforeSend: unknown }): null => {
  given.beforeSend.push(props.beforeSend)
  return null
}
vi.mock('@vercel/analytics/next', () => ({ Analytics: take }))
vi.mock('@vercel/speed-insights/next', () => ({ SpeedInsights: take }))

describe('SiteAnalytics', () => {
  it('sends neither service what follows # in an address', () => {
    render(<SiteAnalytics />)
    expect(given.beforeSend).toHaveLength(2)
    for (const beforeSend of given.beforeSend as BeforeSend[]) {
      expect(
        beforeSend({ type: 'pageview', url: 'https://x.example/login/cancel-reset#secret' }),
      ).toEqual({ type: 'pageview', url: 'https://x.example/login/cancel-reset' })
    }
  })
})
