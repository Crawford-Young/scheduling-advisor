'use client'
import { Analytics } from '@vercel/analytics/next'
import { SpeedInsights } from '@vercel/speed-insights/next'

interface Measured {
  readonly url: string
}

/** What follows `#` never reaches a server on its own, so it is not sent here either: an emailed link's secret sits there. */
export function withoutFragment<T extends Measured>(event: T): T {
  const [url = ''] = event.url.split('#')
  return { ...event, url }
}

/** Page counts and page speed. */
export function SiteAnalytics(): React.JSX.Element {
  return (
    <>
      <Analytics beforeSend={withoutFragment} />
      <SpeedInsights beforeSend={withoutFragment} />
    </>
  )
}
