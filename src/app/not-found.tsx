import type { Metadata } from 'next'
import Link from 'next/link'
import { IntroWithdraw } from '@/components/splash/intro-withdraw'
import { Button, ErrorPage } from '@/lib/ui'

export const metadata: Metadata = {
  title: 'Page not found | Cybond',
  description: 'There is no page at this address.',
}

/**
 * The root 404 for every unmatched URL (Next still answers HTTP 404). It renders
 * inside the root layout only, with no app shell, as the library's `ErrorPage`.
 * It declares no canonical link: a missing page has no canonical address.
 * An app route's notFound() can still land it inside the app shell once the
 * (app) layout has streamed; `IntroWithdraw` keeps the intro off it then.
 */
export default function NotFound(): React.JSX.Element {
  return (
    <main className="mx-auto max-w-3xl px-6 py-16">
      <IntroWithdraw />
      <ErrorPage
        code={404}
        title="Page not found"
        description="There is no page at this address."
        action={
          <Button asChild variant="outline" className="min-h-11">
            <Link href="/">Back to Cybond</Link>
          </Button>
        }
      />
    </main>
  )
}
