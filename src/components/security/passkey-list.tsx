'use client'
import * as React from 'react'
import { useState } from 'react'
import { ListRow } from '@/components/ui-shims/list-row'
import { makePasskey } from '@/lib/passkey-browser'
import { Button, toast } from '@/lib/ui'
import { addPasskey, deletePasskey, startAddingPasskey } from '@/server/actions/security'
import { ConfirmButton } from './confirm-button'
import { RecoveryCodesDialog } from './recovery-codes-dialog'
import { useSecurityChange } from './use-security-change'

export interface PasskeyRow {
  readonly id: string
  readonly name: string
  /** "Added Dec 1, 2026", in the viewer's zone. */
  readonly detail: string
}

interface PasskeyListProps {
  readonly passkeys: readonly PasskeyRow[]
  /** What removing one means, said before it goes. Without it, none can be removed here. */
  readonly removal?: string
}

async function newPasskey(): ReturnType<typeof addPasskey> {
  const asked = await startAddingPasskey()
  if (!('options' in asked)) return asked
  const made = await makePasskey(asked.options)
  return 'error' in made ? made : addPasskey(made.answer)
}

export function PasskeyList({ passkeys, removal }: PasskeyListProps): React.JSX.Element {
  const { busy, change, anchor, focusAnchor } = useSecurityChange()
  const [codes, setCodes] = useState<readonly string[] | null>(null)

  function add(): void {
    change(newPasskey, ({ recoveryCodes }) => {
      setCodes(recoveryCodes)
      toast.success('Passkey added.')
    })
  }

  return (
    <div className="space-y-2">
      {passkeys.length > 0 && (
        <ul className="divide-border divide-y">
          {passkeys.map(({ id, name, detail }) => (
            <ListRow
              key={id}
              title={name}
              meta={detail}
              trailing={
                removal !== undefined && (
                  <ConfirmButton
                    action="Remove"
                    label={`Remove passkey ${name}`}
                    title="Remove this passkey?"
                    description={removal}
                    disabled={busy}
                    onConfirm={() =>
                      change(
                        () => deletePasskey(id),
                        () => void toast.success('Passkey removed.'),
                      )
                    }
                  />
                )
              }
            />
          ))}
        </ul>
      )}
      <Button
        ref={anchor}
        type="button"
        variant="outline"
        className="min-h-11"
        disabled={busy}
        onClick={add}
      >
        Add a passkey
      </Button>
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
