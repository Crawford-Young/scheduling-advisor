'use client'

import Link from 'next/link'
import { useId, useState, useTransition } from 'react'

import { Button, Checkbox, Label } from '@/lib/ui'
import { decideAuthorization } from '@/server/actions/oauth-consent'
import type { McpScope } from '@/server/mcp/actor'

// The consent screen (cybond-specs#37, design note §5). Every value arrives
// validated and cleaned from the server (`consentView`); names render as
// text. The action answers a URL and the page navigates there itself: a form
// POST that redirects to the client would be blocked by CSP form-action.

export interface ConsentScreenProps {
  readonly clientName: string
  readonly redirectHost: string
  readonly runsLocally: boolean
  readonly scopes: readonly McpScope[]
  readonly planActive: boolean
  readonly nonce: string
}

interface ScopeCopy {
  readonly scope: McpScope
  readonly title: string
  readonly detail: string
}

const SCOPE_COPY: readonly ScopeCopy[] = [
  {
    scope: 'cybond.read',
    title: 'See your calendar.',
    detail: 'Your events (including private ones), habits and series.',
  },
  {
    scope: 'cybond.write',
    title: 'Change your calendar.',
    detail: 'Add, move and delete events. It can never change or delete a fixed event.',
  },
  {
    scope: 'cybond.checkins',
    title: 'Log check-ins and day ratings.',
    detail: 'Say whether you did an event, and rate your days. It can also see your day ratings.',
  },
]

/** Ticked, disabled and always granted (Q3). */
const LOCKED_SCOPE: McpScope = 'cybond.read'

type Decision = 'allow' | 'deny'

export function ConsentScreen({
  clientName,
  redirectHost,
  runsLocally,
  scopes,
  planActive,
  nonce,
}: ConsentScreenProps): React.JSX.Element {
  const baseId = useId()
  const [ticked, setTicked] = useState<ReadonlySet<McpScope>>(() => new Set(scopes))
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const [leaving, setLeaving] = useState(false)
  const offered = SCOPE_COPY.filter(({ scope }) => scopes.includes(scope))

  function toggle(scope: McpScope, on: boolean): void {
    setTicked((current) => {
      const next = new Set(current)
      if (on) next.add(scope)
      else next.delete(scope)
      return next
    })
  }

  function decide(decision: Decision): void {
    setError(null)
    startTransition(async () => {
      const chosen = decision === 'allow' ? scopes.filter((scope) => ticked.has(scope)) : []
      const result = await decideAuthorization({ decision, nonce, scopes: chosen })
      if ('error' in result) {
        setError(result.error)
        return
      }
      setLeaving(true)
      window.location.assign(result.redirectTo)
    })
  }

  const busy = pending || leaving

  return (
    <section aria-labelledby={`${baseId}-title`} className="flex w-full max-w-md flex-col gap-6">
      <div className="flex flex-col gap-3">
        <h1
          id={`${baseId}-title`}
          className="text-foreground text-2xl font-semibold tracking-tight"
        >
          Connect {clientName} to Cybond?
        </h1>
        <p className="text-foreground text-sm leading-relaxed">
          {clientName} will be able to use your Cybond account while you&apos;re signed in to it
          there. It sends you back to <strong className="font-semibold">{redirectHost}</strong>.
        </p>
        <p className="text-foreground border-border rounded-md border p-3 text-sm leading-relaxed">
          Cybond hasn&apos;t checked who made this app. Only continue if you started this from an
          app you trust.
        </p>
        {runsLocally && (
          <p className="text-muted-foreground text-sm">This app runs on your own computer.</p>
        )}
      </div>

      {planActive ? (
        <fieldset className="flex flex-col gap-3">
          <legend className="text-foreground mb-3 text-sm font-semibold">
            It will be able to:
          </legend>
          {offered.map(({ scope, title, detail }) => {
            const id = `${baseId}-${scope}`
            return (
              <div key={scope} className="flex items-start gap-3">
                <Checkbox
                  id={id}
                  aria-describedby={`${id}-detail`}
                  className="mt-0.5"
                  checked={scope === LOCKED_SCOPE || ticked.has(scope)}
                  disabled={scope === LOCKED_SCOPE || busy}
                  onCheckedChange={(next) => toggle(scope, next === true)}
                />
                <div className="flex flex-col gap-1">
                  <Label htmlFor={id} className="text-foreground text-sm font-medium">
                    {title}
                  </Label>
                  <p id={`${id}-detail`} className="text-muted-foreground text-sm">
                    {detail}
                  </p>
                </div>
              </div>
            )
          })}
        </fieldset>
      ) : (
        <p className="text-foreground text-sm">
          Connecting apps needs a Cybond plan.{' '}
          <Link
            href="/upgrade"
            className="text-accent-text font-medium underline underline-offset-4"
          >
            Upgrade
          </Link>
        </p>
      )}

      <div className="flex flex-col gap-2 text-sm">
        <p className="text-foreground">
          <strong className="font-semibold">It will never:</strong> see your friends or their
          events, see your email or payment details, use your Cy tokens, or change your sharing
          settings.
        </p>
        <p className="text-muted-foreground">
          You can disconnect it any time in Settings → Connected apps.
        </p>
      </div>

      {error !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}

      <div className="flex justify-end gap-3">
        <Button type="button" variant="outline" disabled={busy} onClick={() => decide('deny')}>
          {planActive ? 'Deny' : 'Cancel'}
        </Button>
        {planActive && (
          <Button type="button" disabled={busy} onClick={() => decide('allow')}>
            Allow
          </Button>
        )}
      </div>
    </section>
  )
}
