'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Archive, ArchiveRestore, Pencil, Trash2 } from 'lucide-react'
import { archiveGoal, deleteGoal } from '@/server/actions/goals'
import { NOTICED, noticeOrThrow } from '@/lib/action-error-notice'
import { actionErrorText } from '@/lib/goals/builder'
import { Button, ConfirmDialog, toast } from '@/lib/ui'

// 44 px: the smallest comfortable touch target (WCAG 2.5.5).
const TAP_CLASS = 'min-h-11'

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

  function setArchived(next: boolean): void {
    startTransition(async () => {
      const result = await archiveGoal({ id: goalId, archived: next }).catch(noticeOrThrow)
      if (result === NOTICED) return
      if ('error' in result) {
        toast.error(actionErrorText(result.error, 'Could not update the goal. Try again.'))
        return
      }
      React.startTransition(() => router.refresh())
    })
  }

  function remove(): void {
    startTransition(async () => {
      const result = await deleteGoal({ id: goalId }).catch(noticeOrThrow)
      if (result === NOTICED) return
      if ('error' in result) {
        toast.error(actionErrorText(result.error, 'Could not delete the goal. Try again.'))
        return
      }
      // A raw push drops under view transitions (TESTING-TRAPS).
      React.startTransition(() => router.push('/goals'))
    })
  }

  return (
    <div className="flex flex-wrap gap-2">
      {!archived && (
        <Button asChild variant="outline" className={TAP_CLASS}>
          <Link href={`/goals/${goalId}/edit`}>
            <Pencil aria-hidden="true" />
            Edit
          </Link>
        </Button>
      )}
      {archived ? (
        <ConfirmDialog
          trigger={
            <Button type="button" variant="outline" className={TAP_CLASS} disabled={pending}>
              <ArchiveRestore aria-hidden="true" />
              Restore
            </Button>
          }
          title={`Restore “${title}”?`}
          description="It returns to your goals list."
          confirmLabel="Restore"
          onConfirm={() => setArchived(false)}
        />
      ) : (
        <ConfirmDialog
          trigger={
            <Button type="button" variant="outline" className={TAP_CLASS} disabled={pending}>
              <Archive aria-hidden="true" />
              Archive
            </Button>
          }
          title={`Archive “${title}”?`}
          description="It leaves your goals list. Its targets and entries stay, and you can restore it here."
          confirmLabel="Archive"
          onConfirm={() => setArchived(true)}
        />
      )}
      <ConfirmDialog
        trigger={
          <Button type="button" variant="outline" className={TAP_CLASS} disabled={pending}>
            <Trash2 aria-hidden="true" />
            Delete
          </Button>
        }
        tone="destructive"
        title={`Delete “${title}”?`}
        description="The goal and its targets are deleted. Its measures and their entries stay."
        confirmLabel="Delete"
        onConfirm={remove}
      />
    </div>
  )
}
