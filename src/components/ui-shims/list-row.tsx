import * as React from 'react'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { LinkPendingReporter } from '@/components/layout/nav-progress'

// App-side shim for the library's missing row primitive
// (Crawford-Young/component-library#247): a 48px, full-width row for a plain
// list separated by hairlines, never a card per item. Delete once the library
// ships its row.
export const LIST_ROW_CLASS =
  'flex min-h-12 w-full items-center gap-3 rounded-md px-2 text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

interface ListRowLinkProps {
  readonly href: string
  readonly icon: React.ReactNode
  readonly label: string
  readonly detail?: string
}

export function ListRowLink({ href, icon, label, detail }: ListRowLinkProps): React.JSX.Element {
  return (
    <li>
      <Link href={href} className={LIST_ROW_CLASS}>
        <span className="text-muted-foreground flex shrink-0" aria-hidden="true">
          {icon}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
        {detail !== undefined && (
          <span className="text-muted-foreground shrink-0 tabular-nums">{detail}</span>
        )}
        <ChevronRight className="text-muted-foreground h-4 w-4 shrink-0" aria-hidden="true" />
        <LinkPendingReporter />
      </Link>
    </li>
  )
}

// The same row when the row itself goes nowhere and its trailing controls act
// (edit, delete): no hover tint, so only the real targets look pressable.
const LIST_ROW_STATIC_CLASS = 'flex min-h-12 w-full items-center gap-3 px-2 py-1 text-sm'

interface ListRowProps {
  /** A small mark before the text (e.g. a colour dot); decorative. */
  readonly leading?: React.ReactNode
  readonly title: string
  /** Inline after the title, e.g. the fixed lock. */
  readonly titleSuffix?: React.ReactNode
  /** One muted line under the title; it may wrap on a phone. */
  readonly meta?: React.ReactNode
  /** Right-aligned content and controls. */
  readonly trailing?: React.ReactNode
}

export function ListRow({
  leading,
  title,
  titleSuffix,
  meta,
  trailing,
}: ListRowProps): React.JSX.Element {
  return (
    <li className={LIST_ROW_STATIC_CLASS}>
      {leading}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-foreground min-w-0 truncate font-medium">{title}</span>
          {titleSuffix}
        </div>
        {meta !== undefined && <p className="text-muted-foreground text-xs">{meta}</p>}
      </div>
      {trailing}
    </li>
  )
}
