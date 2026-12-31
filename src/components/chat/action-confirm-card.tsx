'use client'
import {
  ConfirmCard,
  type ConfirmCardBulk,
  type ConfirmOutcome,
  type ConfirmRefusal,
} from '@/components/chat/confirm-card'
import { Badge } from '@/lib/ui'

export type ActionConfirmRefusal = ConfirmRefusal
export type ActionConfirmOutcome = ConfirmOutcome<ActionConfirmRefusal>
export type ActionCardBulk = ConfirmCardBulk<ActionConfirmRefusal>

export interface ActionConfirmCardProps {
  readonly action: string
  // 'habit' | 'goal' | 'activity' are legacy — proposeAction emits only
  // 'event' since habits slice 2 retired activities ('habit'/'goal' went at
  // the A7 rewrite), but old persisted messages still render this card with
  // those values, so they stay in the union.
  readonly entityType: 'habit' | 'goal' | 'event' | 'activity'
  readonly date?: string
  readonly time?: string
  readonly detail?: string
  /** Makes the change (cybond-specs#52), or sends a legacy card's line. */
  readonly onConfirm: () => Promise<ActionConfirmOutcome>
  readonly onDeny: (reason: string) => void
  /** The message's "Confirm all" batch, when this card can join one (cybond-specs#50). */
  readonly bulk?: ActionCardBulk
}

/** What an action card proposes, over the shared Confirm and Deny. */
export function ActionConfirmCard({
  action,
  entityType,
  date,
  time,
  detail,
  onConfirm,
  onDeny,
  bulk,
}: ActionConfirmCardProps): React.JSX.Element {
  const dateTime = [date, time].filter(Boolean).join(' · ')
  return (
    <ConfirmCard
      name={action}
      onConfirm={() => onConfirm()}
      onDeny={onDeny}
      bulk={bulk}
      heading={
        <>
          <p className="text-card-foreground truncate text-sm font-medium max-[20rem]:wrap-anywhere max-[20rem]:whitespace-normal">
            {action}
          </p>
          {dateTime && (
            <p className="text-muted-foreground mt-0.5 text-xs">
              {dateTime}
              {/* One neutral tone for every type: the word names it. A span,
                    since a div is invalid inside this <p>. */}
              <Badge
                asChild
                variant="secondary"
                className="ml-2 text-[10px] tracking-wide uppercase"
              >
                <span>{entityType}</span>
              </Badge>
            </p>
          )}
          {detail && <p className="text-muted-foreground mt-1 text-xs">{detail}</p>}
        </>
      }
    />
  )
}
