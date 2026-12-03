import type { Metadata } from 'next'
import Link from 'next/link'

export const metadata: Metadata = {
  title: 'Page not found | Cybond',
  description: 'There is no page at this address.',
}

/**
 * The root 404 for every unmatched URL (Next still answers HTTP 404). It renders
 * inside the root layout only, with no app shell, in the policy pages' look.
 * It declares no canonical link: a missing page has no canonical address.
 */
export default function NotFound(): React.JSX.Element {
  return (
    <main className="mx-auto max-w-3xl px-6 py-16">
      <h1 className="text-4xl font-bold tracking-tight">Page not found</h1>
      <p className="text-muted-foreground mt-3">There is no page at this address.</p>
      <Link href="/" className="text-foreground mt-8 inline-block underline underline-offset-4">
        Back to Cybond
      </Link>
    </main>
  )
}
