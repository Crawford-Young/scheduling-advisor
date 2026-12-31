'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Archive, ArchiveRestore, Pencil, Trash2 } from 'lucide-react'
import { archiveGoal, deleteGoal } from '@/server/actions/goals'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { actionErrorText } from '@/lib/goals/builder'
import { GOAL_NOT_FOUND } from '@/lib/goals/refusals'
import {
  AlertDialog,
  AlertDialogAction,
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
import { HeldButton } from '@/components/common/held-button'
import { noteGoalDeleted } from './deleted-goal'

// 44 px: the smallest comfortable touch target (WCAG 2.5.5).
const TAP_CLASS = 'min-h-11'

interface ConfirmProps {
  readonly trigger: React.ReactNode
  readonly title: string
  readonly description: string
  readonly action: string
  readonly busy: boolean
  readonly onConfirm: () => void
}

function ConfirmButton({
  trigger,
  title,
  description,
  action,
  busy,
  onConfirm,
}: ConfirmProps): React.JSX.Element {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <HeldButton type="button" variant="outline" className={TAP_CLASS} busy={busy}>
          {trigger}
        </HeldButton>
      </AlertDialogTrigger>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

interface GoalActionsProps {
  readonly goalId: string
  readonly title: string
  readonly archived: boolean
}

/**
 * Edit (an active goal only: an archived one is restored first), archive or
 * restore, and delete, the last two each behind a confirmation.
 */
export function GoalActions({ goalId, title, archived }: GoalActionsProps): React.JSX.Element {
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const catchUp = useRefreshWhenReachable(() => React.startTransition(() => router.refresh()))
  const [status, setStatus] = React.useState('')

  function setArchived(next: boolean): void {
    setStatus('')
    startTransition(async () => {
      const result = await archiveGoal({ id: goalId, archived: next }).catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) {
        catchUp()
        return
      }
      // A goal that is gone cannot be tried again: the refresh says so.
      if ('error' in result) {
        if (result.error !== GOAL_NOT_FOUND) {
          toast.error(actionErrorText(result.error, 'Could not update the goal. Try again.'))
          return
        }
      } else {
        setStatus(next ? 'Goal archived.' : 'Goal restored.')
      }
      React.startTransition(() => router.refresh())
    })
  }

  function remove(): void {
    startTransition(async () => {
      const result = await deleteGoal({ id: goalId }).catch(noticeUnconfirmed)
      // Nothing to catch up: if the goal is gone, a refresh would lose this page.
      if (result === NOTICED || result === UNCONFIRMED) return
      // Already gone is what was asked for.
      if ('error' in result && result.error !== GOAL_NOT_FOUND) {
        toast.error(actionErrorText(result.error, 'Could not delete the goal. Try again.'))
        return
      }
      noteGoalDeleted()
      // A raw push drops under view transitions (TESTING-TRAPS).
      React.startTransition(() => router.push('/goals'))
    })
  }

  return (
    <div className="flex flex-wrap gap-2">
      <p role="status" className="sr-only">
        {status}
      </p>
      {!archived && (
        <Button asChild variant="outline" className={TAP_CLASS}>
          <Link href={`/goals/${goalId}/edit`}>
            <Pencil aria-hidden="true" />
            Edit
          </Link>
        </Button>
      )}
      {archived ? (
        <ConfirmButton
          trigger={
            <>
              <ArchiveRestore aria-hidden="true" />
              Restore
            </>
          }
          title={`Restore “${title}”?`}
          description="It returns to your goals list."
          action="Restore"
          busy={pending}
          onConfirm={() => setArchived(false)}
        />
      ) : (
        <ConfirmButton
          trigger={
            <>
              <Archive aria-hidden="true" />
              Archive
            </>
          }
          title={`Archive “${title}”?`}
          description="It leaves your goals list. Its targets and entries stay, and you can restore it here."
          action="Archive"
          busy={pending}
          onConfirm={() => setArchived(true)}
        />
      )}
      <ConfirmButton
        trigger={
          <>
            <Trash2 aria-hidden="true" />
            Delete
          </>
        }
        title={`Delete “${title}”?`}
        description="The goal and its targets are deleted. Its measures and their entries stay."
        action="Delete"
        busy={pending}
        onConfirm={remove}
      />
    </div>
  )
}
