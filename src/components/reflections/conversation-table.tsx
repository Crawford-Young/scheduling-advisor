'use client'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTransition, useState } from 'react'
import { deleteConversation } from '@/server/actions/conversations'
import type { ConversationRow } from '@/server/queries/conversations'
import { MessageSquare, SearchX, Trash2 } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { clearComposerDraft } from '@/lib/chat/composer-draft'
import { announceConversationDeleted } from '@/lib/chat/conversation-deleted'
import { cn } from '@/lib/utils'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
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
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { noticeActionError } from '@/lib/action-error-notice'

// Dense data rows (design system: cells px-3, rows h-12): py-1 around the
// 40px delete button makes a 48px row; the library default is p-4 (57px).
const CELL = 'px-3 py-1'
const HEAD = 'px-3'

const UNTITLED = 'Untitled'
const DELETE_TITLE = 'Delete this conversation?'
const DELETE_DESCRIPTION = 'It will be removed from your reflections.'
// Generic on purpose: the action's own error text never reaches the page.
const DELETE_ERROR = 'Could not delete the conversation. Try again.'

interface ConversationTableProps {
  readonly conversations: ConversationRow[]
  /** True when a type or search filter is applied, so an empty list means "no matches". */
  readonly filtered?: boolean
}

// Token tones, contrast-checked in both themes: check-ins carry the accent,
// general chats stay neutral.
function TypeBadge({ type }: { readonly type: 'check_in' | 'general' }) {
  if (type === 'check_in') {
    return (
      <Badge
        variant="outline"
        className="bg-accent-subtle text-accent-subtle-foreground border-transparent"
      >
        Daily Check-in
      </Badge>
    )
  }
  return <Badge variant="secondary">General</Badge>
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
      // The optimistic hide was wrong: bring the row back.
      function restore(rowId: string): void {
        setDeletedIds((prev) => {
          const next = new Set(prev)
          next.delete(rowId)
          return next
        })
        toast.error(DELETE_ERROR)
      }
      try {
        const result = await deleteConversation(id)
        if (result.error) restore(id)
        else {
          clearComposerDraft(id)
          announceConversationDeleted(id)
        }
      } catch (error) {
        noticeActionError(error)
        restore(id)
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
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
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
    // No action button: the filter bar and New conversation sit right above.
    return filtered ? (
      <EmptyPanel
        testId="reflections-empty"
        icon={SearchX}
        title="No matching conversations"
        description="Try a different search or type."
      />
    ) : (
      <EmptyPanel
        testId="reflections-empty"
        icon={MessageSquare}
        title="No conversations yet"
        description="Start one with New conversation."
      />
    )
  }

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            {/* Phones keep Title, Date and delete; Type and Preview return at sm/md. */}
            <TableHead className={cn(HEAD, 'hidden sm:table-cell')}>Type</TableHead>
            <TableHead className={HEAD}>Title</TableHead>
            <TableHead className={HEAD}>Date</TableHead>
            <TableHead className={cn(HEAD, 'hidden md:table-cell')}>Preview</TableHead>
            <TableHead className="w-px px-0">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow
              key={row.id}
              onClick={() => router.push(`/chat/${row.id}`)}
              className="cursor-pointer"
            >
              <TableCell className={cn(CELL, 'hidden sm:table-cell')}>
                <TypeBadge type={row.type} />
              </TableCell>
              <TableCell className={cn(CELL, 'max-w-[200px] truncate font-medium')}>
                {/* The link is the keyboard and screen-reader path; the row
                    click is a pointer convenience, so the link stops it. */}
                <Link
                  href={`/chat/${row.id}`}
                  onClick={(e) => e.stopPropagation()}
                  className="hover:underline focus-visible:underline"
                >
                  {row.title ?? UNTITLED}
                </Link>
              </TableCell>
              <TableCell className={cn(CELL, 'whitespace-nowrap tabular-nums sm:font-mono')}>
                {formatDate(row.updatedAt)}
              </TableCell>
              {/* w-full + max-w-0: Preview takes the free width and truncates in it. */}
              <TableCell
                className={cn(
                  CELL,
                  'text-muted-foreground hidden w-full max-w-0 truncate md:table-cell',
                )}
              >
                {row.lastMessagePreview || '—'}
              </TableCell>
              <TableCell className="w-px px-0 py-1">
                <IconTooltip label="Delete">
                  <Button
                    variant="ghost"
                    size="icon"
                    // aria-disabled, not native disabled: a held button keeps its focus.
                    aria-disabled={isPending}
                    aria-label={`Delete conversation: ${row.title ?? UNTITLED}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (isPending) return
                      setPendingDeleteId(row.id)
                    }}
                    className="text-muted-foreground hover:text-destructive aria-disabled:hover:text-muted-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </IconTooltip>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {confirmDialog}
    </>
  )
}
