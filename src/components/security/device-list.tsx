'use client'
import * as React from 'react'
import { ListRow } from '@/components/ui-shims/list-row'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  toast,
} from '@/lib/ui'
import { endDevice, endEveryDevice } from '@/server/actions/security'
import { useSecurityChange } from './use-security-change'

export interface DeviceRow {
  readonly id: string
  readonly name: string
  /** "Signed in Dec 1, 2026", in the viewer's zone. */
  readonly detail: string
  /** The one this page is open on: signing out of it is the menu's job. */
  readonly current: boolean
}

interface DeviceListProps {
  readonly devices: readonly DeviceRow[]
}

export function DeviceList({ devices }: DeviceListProps): React.JSX.Element {
  const { busy, change, anchor } = useSecurityChange()
  return (
    <div className="space-y-2">
      <ul className="divide-border divide-y">
        {devices.map(({ id, name, detail, current }) => (
          <ListRow
            key={id}
            title={name}
            meta={current ? `This device · ${detail}` : detail}
            trailing={
              current ? undefined : (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={busy}
                  aria-label={`Sign out ${name}, ${detail}`}
                  onClick={() =>
                    change(
                      () => endDevice(id),
                      () => void toast.success('Signed out.'),
                    )
                  }
                >
                  Sign out
                </Button>
              )
            }
          />
        ))}
      </ul>
      <SignOutEverywhere buttonRef={anchor} />
    </div>
  )
}

interface SignOutEverywhereProps {
  readonly buttonRef: React.Ref<HTMLButtonElement>
}

function SignOutEverywhere({ buttonRef }: SignOutEverywhereProps): React.JSX.Element {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button ref={buttonRef} type="button" variant="outline" className="min-h-11">
          Sign out everywhere
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>Sign out everywhere?</AlertDialogTitle>
          <AlertDialogDescription>
            Every device is signed out, this one too. Your calendars and apps stay connected.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
          {/* A plain submit button: one that also closed the dialog would drop the form unsent. */}
          <form action={endEveryDevice}>
            <Button type="submit" className="min-h-11 w-full">
              Sign out everywhere
            </Button>
          </form>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
