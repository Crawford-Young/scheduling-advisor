'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { UNLINK_REFUSALS } from '@/lib/google-link'
import { Button, toast } from '@/lib/ui'
import { linkGoogle, unlinkGoogle } from '@/server/actions/security'
import { ConfirmButton } from './confirm-button'
import { useSecurityChange } from './use-security-change'

const PAGE = '/settings/security'

interface GoogleSignInProps {
  readonly linked: boolean
  /** Why it has to stay linked; null when it can go. */
  readonly held: keyof typeof UNLINK_REFUSALS | null
  /** Where the code goes that signs in once Google does not. */
  readonly email: string
  /** Why the link that led back here was refused, in words. */
  readonly notice: string | null
}

/** Google as a way to sign in: added, or taken away. */
export function GoogleSignIn({
  linked,
  held,
  email,
  notice,
}: GoogleSignInProps): React.JSX.Element {
  const router = useRouter()
  const { busy, change, anchor } = useSecurityChange()

  function unlink(): void {
    change(unlinkGoogle, () => {
      toast.success('Google unlinked.')
      // The refusal is in the address, and about a link that is gone now.
      if (notice !== null) router.replace(PAGE, { scroll: false })
    })
  }

  return (
    <div className="space-y-2">
      {notice !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {notice}
        </p>
      )}
      <p className="text-foreground text-sm">
        {linked ? 'Google is linked.' : 'Google is not linked.'}
      </p>
      {held !== null && (
        <p className="text-muted-foreground text-sm">
          {`You cannot unlink it now. ${UNLINK_REFUSALS[held]}`}
        </p>
      )}
      {!linked && (
        <Button
          ref={anchor}
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={() => change(linkGoogle)}
        >
          Link Google
        </Button>
      )}
      {linked && held === null && (
        <ConfirmButton
          buttonRef={anchor}
          action="Unlink Google"
          title="Unlink Google?"
          description={`You can no longer sign in with Google. You can sign in with a code sent to ${email}. Devices signed in now stay signed in, and a connected calendar stays connected.`}
          disabled={busy}
          onConfirm={unlink}
        />
      )}
    </div>
  )
}
