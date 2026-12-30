'use client'

import Link from 'next/link'
import { useId, useState, useTransition } from 'react'

import { NOTICED, noticeStaleBuild } from '@/lib/action-error-notice'
import { Checkbox, Label } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { decideAuthorization } from '@/server/actions/oauth-consent'
import type { OAuthScope } from '@/server/oauth/config'
import { scopeCopyOf } from './scope-copy'

// The consent screen (cybond-specs#37, design note §5). Every value arrives
// validated and cleaned from the server (`consentView`); names render as
// text. The action answers a URL and the page navigates there itself: a form
// POST that redirects to the client would be blocked by CSP form-action.

export interface ConsentScreenProps {
  readonly clientName: string
  /** Cybond's own extension, decided by the server from the client id. */
  readonly firstParty: boolean
  readonly redirectHost: string
  readonly runsLocally: boolean
  readonly scopes: readonly OAuthScope[]
  readonly planActive: boolean
  readonly nonce: string
}

/** Ticked, disabled and always granted (Q3); the extension's one scope too (#841). */
const LOCKED_SCOPES: ReadonlySet<OAuthScope> = new Set(['cybond.read', 'blocker:read'])

type Decision = 'allow' | 'deny'

/**
 * A decision from an older build shows the update notice and keeps the page
 * (#49). Any other failure, an ended session included, throws to the route's
 * error boundary as before: this auth flow keeps its own handling of those.
 */
function noticeStaleOrThrow(error: unknown): typeof NOTICED {
  if (noticeStaleBuild(error)) return NOTICED
  throw error
}

export function ConsentScreen({
  clientName,
  firstParty,
  redirectHost,
  runsLocally,
  scopes,
  planActive,
  nonce,
}: ConsentScreenProps): React.JSX.Element {
  const baseId = useId()
  const [ticked, setTicked] = useState<ReadonlySet<OAuthScope>>(() => new Set(scopes))
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const [leaving, setLeaving] = useState(false)
  const offered = scopeCopyOf(scopes)

  function toggle(scope: OAuthScope, on: boolean): void {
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
      const result = await decideAuthorization({ decision, nonce, scopes: chosen }).catch(
        noticeStaleOrThrow,
      )
      if (result === NOTICED) return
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
        {firstParty ? (
          <p className="text-foreground text-sm leading-relaxed">
            {clientName} is a browser extension made by Cybond. It blocks the sites on your list
            except during the events you choose.
          </p>
        ) : (
          <>
            <p className="text-foreground text-sm leading-relaxed">
              {clientName} will be able to use your Cybond account while you&apos;re signed in to it
              there. It sends you back to <strong className="font-semibold">{redirectHost}</strong>.
            </p>
            <p className="text-foreground border-border rounded-md border p-3 text-sm leading-relaxed">
              Cybond hasn&apos;t checked who made this app. Only continue if you started this from
              an app you trust.
            </p>
          </>
        )}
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
                  checked={LOCKED_SCOPES.has(scope) || ticked.has(scope)}
                  disabled={LOCKED_SCOPES.has(scope) || busy}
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
          <strong className="font-semibold">It will never:</strong>{' '}
          {firstParty
            ? 'see any other event, change your calendar, or tell Cybond which sites you visit.'
            : 'see your friends or their events, see your email or payment details, use your Cy tokens, or change your sharing settings.'}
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
        <HeldButton
          dimmed
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => decide('deny')}
        >
          {planActive ? 'Deny' : 'Cancel'}
        </HeldButton>
        {planActive && (
          <HeldButton dimmed type="button" disabled={busy} onClick={() => decide('allow')}>
            Allow
          </HeldButton>
        )}
      </div>
    </section>
  )
}
