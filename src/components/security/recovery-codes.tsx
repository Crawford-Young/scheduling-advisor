'use client'
import * as React from 'react'
import { useState } from 'react'
import { makeRecoveryCodes } from '@/server/actions/security'
import { ConfirmButton } from './confirm-button'
import { RecoveryCodesDialog } from './recovery-codes-dialog'
import { useSecurityChange } from './use-security-change'

interface RecoveryCodesProps {
  /** How many are unused. */
  readonly left: number
}

/** How many recovery codes are left, and new ones in place of them all. */
export function RecoveryCodes({ left }: RecoveryCodesProps): React.JSX.Element {
  const { busy, change } = useSecurityChange()
  const [codes, setCodes] = useState<readonly string[] | null>(null)
  return (
    <div className="space-y-2">
      <p className="text-foreground text-sm">{left === 1 ? '1 code left' : `${left} codes left`}</p>
      <ConfirmButton
        action="Make new codes"
        title="Make new recovery codes?"
        description="The codes you have now stop working."
        disabled={busy}
        onConfirm={() => change(makeRecoveryCodes, ({ recoveryCodes }) => setCodes(recoveryCodes))}
      />
      {codes !== null && <RecoveryCodesDialog codes={codes} onSaved={() => setCodes(null)} />}
    </div>
  )
}
