'use client'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTransition, useState } from 'react'
import { deleteConversation } from '@/server/actions/conversations'
import type { ConversationRow } from '@/server/queries/conversations'
import { Trash2 } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from '@/lib/ui'

const DELETE_TITLE = 'Delete this conversation?'
const DELETE_DESCRIPTION = 'It will be removed from your reflections.'
// Generic on purpose: the action's own error text never reaches the page.
const DELETE_ERROR = 'Could not delete the conversation. Try again.'

interface ConversationTableProps {
  readonly conversations: ConversationRow[]
  /** True when a type or search filter is applied, so an empty list means "no matches". */
  readonly filtered?: boolean
}

function TypeBadge({ type }: { readonly type: 'check_in' | 'general' }) {
  if (type === 'check_in') {
    return (
      <Badge variant="outline" className="border-blue-500/30 bg-blue-500/15 text-blue-400">
        Daily Check-in
      </Badge>
    )
  }
  return (
    <Badge variant="outline" className="border-purple-500/30 bg-purple-500/15 text-purple-400">
      General
    </Badge>
  )
}

function formatDate(date: Date): string {
  return new Date(date).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

export function ConversationTable({ conversations, filtered = false }: ConversationTableProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  // Rows derive from the prop so a new ?type=/?q= result re-renders; only the
  // optimistic deletes are local state.
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const rows = conversations.filter((r) => !deletedIds.has(r.id))

  function handleConfirmDelete(): void {
    // A second click while the dialog animates closed finds no pending id.
    const id = pendingDeleteId
    if (id === null) return
    setPendingDeleteId(null)
    setDeletedIds((prev) => new Set(prev).add(id))
    startTransition(async () => {
      try {
        await deleteConversation(id)
      } catch {
        // The optimistic hide was wrong: bring the row back.
        setDeletedIds((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
        toast.error(DELETE_ERROR)
      }
    })
  }

  // The dialog sits outside the table: React events bubble through portals,
  // so a dialog inside a row would hand its button clicks to the row's onClick.
  const confirmDialog = (
    <AlertDialog
      open={pendingDeleteId !== null}
      // No AlertDialogTrigger: the trash button opens it, so a change is always a close.
      onOpenChange={() => setPendingDeleteId(null)}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{DELETE_TITLE}</AlertDialogTitle>
          <AlertDialogDescription>{DELETE_DESCRIPTION}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={handleConfirmDelete}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  if (rows.length === 0) {
    return (
      <p className="text-muted-foreground py-12 text-center text-sm">
        {filtered
          ? 'No matching conversations.'
          : 'No conversations yet. Tap the AI button to start one.'}
      </p>
    )
  }

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Type</TableHead>
            <TableHead>Title</TableHead>
            <TableHead>Date</TableHead>
            <TableHead>Preview</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow
              key={row.id}
              onClick={() => router.push(`/chat/${row.id}`)}
              className="cursor-pointer"
            >
              <TableCell>
                <TypeBadge type={row.type} />
              </TableCell>
              <TableCell className="max-w-[200px] truncate font-medium">
                {/* The link is the keyboard and screen-reader path; the row
                    click is a pointer convenience, so the link stops it. */}
                <Link
                  href={`/chat/${row.id}`}
                  onClick={(e) => e.stopPropagation()}
                  className="hover:underline focus-visible:underline"
                >
                  {row.title ?? 'Untitled'}
                </Link>
              </TableCell>
              <TableCell className="whitespace-nowrap">{formatDate(row.updatedAt)}</TableCell>
              <TableCell className="text-muted-foreground max-w-[300px] truncate">
                {row.lastMessagePreview || '—'}
              </TableCell>
              <TableCell>
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={isPending}
                  aria-label="Delete conversation"
                  onClick={(e) => {
                    e.stopPropagation()
                    setPendingDeleteId(row.id)
                  }}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {confirmDialog}
    </>
  )
}
