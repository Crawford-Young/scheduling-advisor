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
  /** Whether the person said they wrote them down. */
  readonly saved: boolean
}

const FEW = 3

function warning(left: number, saved: boolean): string | null {
  if (left === 0) return 'If you lose your device, you will have no way in. Make new ones.'
  if (!saved) return 'You have not saved your recovery codes. Make new ones.'
  return left <= FEW ? 'You are running out. Make new ones.' : null
}

/** How many recovery codes are left, and new ones in place of them all. */
export function RecoveryCodes({ left, saved }: RecoveryCodesProps): React.JSX.Element {
  const { busy, change, anchor, focusAnchor } = useSecurityChange()
  const [codes, setCodes] = useState<readonly string[] | null>(null)
  const warn = warning(left, saved)
  return (
    <div className="space-y-2">
      <p className="text-foreground text-sm">{left === 1 ? '1 code left' : `${left} codes left`}</p>
      {warn !== null && <p className="text-destructive-text text-sm">{warn}</p>}
      <ConfirmButton
        buttonRef={anchor}
        action="Make new codes"
        title="Make new recovery codes?"
        description="The codes you have now stop working."
        disabled={busy}
        onConfirm={() => change(makeRecoveryCodes, ({ recoveryCodes }) => setCodes(recoveryCodes))}
      />
      {codes !== null && (
        <RecoveryCodesDialog
          codes={codes}
          onClose={() => setCodes(null)}
          returnFocus={focusAnchor}
        />
      )}
    </div>
  )
}
