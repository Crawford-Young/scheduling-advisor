'use client'

import * as React from 'react'
import { AlertDialog, AlertDialogTrigger } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { Row } from '@/components/ui-shims/row'
import { DeleteAccountDialog, type DeleteAccountPerson } from './delete-account-dialog'
import { SettingsSection } from './settings-section'

/** The last section: it acts on its own, so it never joins the sticky Save. */
export function DeleteAccountSection(person: DeleteAccountPerson): React.JSX.Element {
  // Keyed by opening: typed text and an old error don't come back.
  const [opening, setOpening] = React.useState(0)
  const [open, setOpen] = React.useState(false)
  return (
    <SettingsSection id="delete-account" title="Delete account">
      <Row
        label="Delete your account and everything in it"
        description="You cannot undo this."
        trailing={
          <AlertDialog
            open={open}
            onOpenChange={(next) => {
              setOpen(next)
              if (next) setOpening((count) => count + 1)
            }}
          >
            <AlertDialogTrigger asChild>
              <HeldButton type="button" variant="destructive" className="min-h-11">
                Delete account
              </HeldButton>
            </AlertDialogTrigger>
            <DeleteAccountDialog key={opening} {...person} onClose={() => setOpen(false)} />
          </AlertDialog>
        }
      />
    </SettingsSection>
  )
}
