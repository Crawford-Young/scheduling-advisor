'use client'

import Link from 'next/link'
import { useId, useState, useTransition } from 'react'

import { NOTICED, noticeStaleBuild } from '@/lib/action-error-notice'
import { Checkbox, Label } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { SignOutForm } from '@/components/layout/sign-out-form'
import { decideAuthorization } from '@/server/actions/oauth-consent'
import type { OAuthScope } from '@/server/oauth/config'
import { firstPartyCopyOf } from './first-party-copy'
import { scopeCopyOf } from './scope-copy'

// The consent screen (cybond-specs#37, design note §5). Every value arrives
// validated and cleaned from the server (`consentView`); names render as
// text. The action answers a URL and the page navigates there itself: a form
// POST that redirects to the client would be blocked by CSP form-action.

export interface ConsentScreenProps {
  readonly clientName: string
  /** One of Cybond's own clients, decided by the server from the client id. */
  readonly firstParty: boolean
  readonly redirectHost: string
  readonly runsLocally: boolean
  readonly scopes: readonly OAuthScope[]
  readonly planActive: boolean
  readonly nonce: string
  /** The signed-in person as they know themselves (`ownAccountName`): whose account is connected. */
  readonly signedInAs: string
  /** The server action behind "Not you?": signs this browser out, then goes to `switchAccountPath`. */
  readonly switchAccount: () => Promise<void>
  /** Sign-in as someone else, then this same request. */
  readonly switchAccountPath: string
}

/** Ticked, disabled and always granted (Q3); so is the one scope of a client of Cybond's own. */
const ALWAYS_LOCKED: OAuthScope = 'cybond.read'

// 44px tall, a full phone tap target.
const SWITCH_CLASS =
  'text-foreground focus-visible:ring-ring inline-flex min-h-11 items-center rounded-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none'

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
  signedInAs,
  switchAccount,
  switchAccountPath,
}: ConsentScreenProps): React.JSX.Element {
  const baseId = useId()
  const [ticked, setTicked] = useState<ReadonlySet<OAuthScope>>(() => new Set(scopes))
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const [leaving, setLeaving] = useState(false)
  const [switching, setSwitching] = useState(false)
  const offered = scopeCopyOf(scopes)
  const own = firstParty ? firstPartyCopyOf(scopes) : null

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

  const deciding = pending || leaving
  const busy = deciding || switching

  return (
    <section aria-labelledby={`${baseId}-title`} className="flex w-full max-w-md flex-col gap-6">
      <div className="flex flex-col gap-3">
        <h1
          id={`${baseId}-title`}
          className="text-foreground text-2xl font-semibold tracking-tight wrap-anywhere"
        >
          {/* A name its app chose can read like our own words: quoted and isolated. */}
          {own === null ? (
            <>
              Connect “<bdi>{clientName}</bdi>” to Cybond?
            </>
          ) : (
            own.heading
          )}
        </h1>
        <div className="flex flex-wrap items-center gap-x-4 text-sm">
          <p className="text-foreground min-w-0 wrap-anywhere">
            Signed in as <strong className="font-semibold">{signedInAs}</strong>
          </p>
          {/* A decision on its way is this person's: no change of account under it. */}
          <div inert={deciding} className={deciding ? 'opacity-50' : undefined}>
            <SignOutForm
              action={switchAccount}
              signInPath={switchAccountPath}
              onSigningOut={setSwitching}
              className={SWITCH_CLASS}
            >
              Not you? Use another account
            </SignOutForm>
          </div>
        </div>
        {own !== null ? (
          <p className="text-foreground text-sm leading-relaxed">{own.intro}</p>
        ) : (
          <>
            <p className="text-foreground text-sm leading-relaxed">
              “<bdi>{clientName}</bdi>” will be able to use your Cybond account while you&apos;re
              signed in to it there. It sends you back to{' '}
              <strong className="font-semibold">{redirectHost}</strong>.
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
            const locked = own !== null || scope === ALWAYS_LOCKED
            return (
              <div key={scope} className="flex items-start gap-3">
                <Checkbox
                  id={id}
                  aria-describedby={`${id}-detail`}
                  className="mt-0.5"
                  checked={locked || ticked.has(scope)}
                  disabled={locked || busy}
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
          {own !== null
            ? own.never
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
