import * as React from 'react'
import { Check, Circle } from 'lucide-react'
import { safeHttpsHref, type ChecklistView, type DetailView } from '@/lib/detail-views'

const ICON_CLASS = 'mt-0.5 size-3 shrink-0'

function ChecklistDetail({ view }: { readonly view: ChecklistView }): React.JSX.Element {
  const labelId = React.useId()
  return (
    <div className="space-y-1">
      <p id={labelId} className="text-foreground text-xs font-medium">
        {view.label}
      </p>
      <ul aria-labelledby={labelId} className="space-y-0.5">
        {view.items.map((item) => (
          <li key={item.id} className="text-muted-foreground flex gap-1.5 text-xs">
            {item.done ? (
              <Check aria-hidden="true" className={ICON_CLASS} />
            ) : (
              <Circle aria-hidden="true" className={ICON_CLASS} />
            )}
            <span className="min-w-0 break-words">
              <span className="sr-only">{item.done ? 'Done: ' : 'Not done: '}</span>
              {item.text}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function LinkDetail({
  label,
  url,
}: {
  readonly label: string
  readonly url: string
}): React.JSX.Element {
  // Re-checked at render, whatever the server sent: only https: reaches an href.
  const href = safeHttpsHref(url)
  if (href === null) return <p className="text-foreground text-xs break-words">{label}</p>
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-foreground text-xs font-medium break-words underline underline-offset-4"
    >
      {label}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  )
}

function DetailItem({ view }: { readonly view: DetailView }): React.JSX.Element {
  switch (view.kind) {
    case 'note':
      return (
        <p className="text-muted-foreground text-xs break-words whitespace-pre-wrap">{view.text}</p>
      )
    case 'checklist':
      return <ChecklistDetail view={view} />
    case 'link':
      return <LinkDetail label={view.label} url={view.url} />
  }
}

/** The chip popover's read-only detail blocks: notes, checklists and links. */
export function EventDetailsView({
  views,
}: {
  readonly views: readonly DetailView[]
}): React.JSX.Element {
  return (
    <div className="border-border space-y-2 border-t px-3 py-2">
      {views.map((view) => (
        <DetailItem key={view.id} view={view} />
      ))}
    </div>
  )
}
