'use client'
import * as React from 'react'
import type { ActionCardBatchProps } from '@/components/chat/action-card-batch'
import { EditedPlansList, SAVE_ANYWAY_LABEL } from '@/components/calendar/edited-plans-confirm'
import { CardBatch, CONFIRM_ALL_LABEL, type CardBatchValue } from '@/components/chat/card-batch'
import { useUse24h } from '@/components/chat/clock-setting'
import { ConfirmCard } from '@/components/chat/confirm-card'
import type { ChatAppendMessage } from '@/components/chat/proposal-card-shell'
import {
  makeSeriesChanges,
  type SeriesOutcome,
  type SeriesRefusal,
} from '@/components/chat/proposed-series-change'
import { confirmedLine, denyLine } from '@/lib/chat/card-signal'
import {
  MAX_SERIES_CHANGES,
  seriesChangeHead,
  seriesChangeSummary,
  type DrawnSeriesChanges,
  type SeriesChangeCard as SeriesCard,
} from '@/lib/chat/series-change'
import { Button } from '@/lib/ui'

// Cy's changes to whole series (docs/agents/chat.md): one card each, confirmed
// on its own or with the answer's other series cards. Event cards batch apart.

type SeriesBatchValue = CardBatchValue<SeriesCard, SeriesRefusal>

const SeriesBatchContext = React.createContext<SeriesBatchValue | null>(null)

const CONFIRM_ALL_SERIES_LABEL = `${CONFIRM_ALL_LABEL} series`
const KIND_TEXT = 'Whole series'
/** A series may take a while: its upcoming sessions are written again. */
const SAVING_TEXT = 'Saving…'

type OnItemConfirmed = ActionCardBatchProps['onItemConfirmed']

/** "Confirm all" for a message's open series cards. */
export function SeriesCardBatch({
  children,
  append,
  onItemConfirmed,
}: ActionCardBatchProps): React.JSX.Element {
  return (
    <CardBatch
      context={SeriesBatchContext}
      label={CONFIRM_ALL_SERIES_LABEL}
      max={MAX_SERIES_CHANGES}
      makeAll={(cards) => makeSeriesChanges(cards.map((card) => ({ card })))}
      summaryOf={seriesChangeSummary}
      onDone={({ title }) => onItemConfirmed?.(seriesChangeHead(title), 'event')}
      append={append}
    >
      {children}
    </CardBatch>
  )
}

interface SeriesChangeCardProps {
  /** Tells the card apart in its message's batch. */
  readonly id: string
  readonly card: SeriesCard
  readonly append?: (message: ChatAppendMessage) => void
  readonly onItemConfirmed?: OnItemConfirmed
}

function SeriesChangeCard({
  id,
  card,
  append,
  onItemConfirmed,
}: SeriesChangeCardProps): React.JSX.Element {
  const { title, lines, notes } = card
  const use24h = useUse24h()
  const batch = React.useContext(SeriesBatchContext)
  const batchJoin = batch?.join
  const join = React.useMemo(
    () =>
      batchJoin === undefined
        ? undefined
        : (settle: (outcome: SeriesOutcome) => void) => batchJoin(id, card, settle),
    [batchJoin, id, card],
  )
  const summary = seriesChangeSummary(card)

  async function confirm(agreed?: SeriesRefusal): Promise<SeriesOutcome> {
    const [outcome] = await makeSeriesChanges([{ card, agreed }])
    if (outcome === 'done') {
      append?.({ role: 'user', content: confirmedLine(summary) })
      onItemConfirmed?.(seriesChangeHead(title), 'event')
    }
    return outcome!
  }

  return (
    <ConfirmCard<SeriesRefusal>
      name={title}
      savingText={SAVING_TEXT}
      onConfirm={confirm}
      onDeny={(reason) => append?.({ role: 'user', content: denyLine(summary, reason), reason })}
      bulk={
        join === undefined
          ? undefined
          : { join, busy: batch?.busy === true, saving: batch?.saving.has(id) === true }
      }
      heading={
        <>
          <p className="text-card-foreground text-sm font-medium wrap-anywhere">{title}</p>
          <p className="text-muted-foreground mt-0.5 text-xs">{KIND_TEXT}</p>
        </>
      }
      refusalDetail={({ editedPlans }, goOn, busy) =>
        editedPlans !== undefined && (
          <div className="mt-2 space-y-2">
            <EditedPlansList sessions={editedPlans} use24h={use24h} />
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                // Starts with the visible text, so voice control still matches it.
                aria-label={`${SAVE_ANYWAY_LABEL}: ${title}`}
                onClick={goOn}
                disabled={busy}
              >
                {SAVE_ANYWAY_LABEL}
              </Button>
            </div>
          </div>
        )
      }
    >
      <ul className="text-card-foreground mt-2 space-y-0.5 text-xs">
        {lines.map((line) => (
          <li key={line} className="wrap-anywhere">
            {line}
          </li>
        ))}
      </ul>
      {notes.map((note) => (
        <p key={note} className="text-muted-foreground mt-1 text-xs wrap-anywhere">
          {note}
        </p>
      ))}
    </ConfirmCard>
  )
}

interface SeriesChangesResultProps extends Omit<SeriesChangeCardProps, 'id' | 'card'> {
  readonly toolCallId: string
  readonly proposal: DrawnSeriesChanges
}

/** The cards of one `proposeSeriesChanges` call, then a line for each series it left out. */
export function SeriesChangesResult({
  toolCallId,
  proposal: { cards, notes },
  append,
  onItemConfirmed,
}: SeriesChangesResultProps): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2">
      {cards.map((card, index) => (
        <SeriesChangeCard
          key={index}
          id={`${toolCallId}:${index}`}
          card={card}
          append={append}
          onItemConfirmed={onItemConfirmed}
        />
      ))}
      {notes.map((note, index) => (
        <p key={index} className="text-muted-foreground text-xs wrap-anywhere">
          {note}
        </p>
      ))}
    </div>
  )
}
