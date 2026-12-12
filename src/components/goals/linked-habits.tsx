'use client'
// A goal's "Linked habits" (cybond-specs#39 S2): the series that work toward
// it, the measure each one's check-in asks for, Unlink, and a form to link
// another. Writes go through linkSeries / unlinkSeries (re-link = upsert).
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { linkSeries, unlinkSeries } from '@/server/actions/goal-links'
import { actionErrorText } from '@/lib/goals/builder'
import { MAX_LINKS_PER_GOAL } from '@/lib/schemas/goals'
import { Button } from '@/lib/ui'
import { FormField, SELECT_CLASS } from './form-field'

const LINK_FAILED = 'Could not link the habit. Try again.'
const UNLINK_FAILED = 'Could not unlink the habit. Try again.'
const CHOOSE_HABIT = 'Choose a habit to link.'

interface Option {
  readonly id: string
  readonly title: string
}

interface MeasureOption {
  readonly id: string
  readonly name: string
}

interface LinkView {
  readonly seriesId: string
  readonly title: string
  readonly promptMeasureId: string | null
}

export interface LinkedHabitsProps {
  readonly goalId: string
  readonly archived: boolean
  readonly links: readonly LinkView[]
  /** The goal's measures: the only ones a check-in may ask for. */
  readonly measures: readonly MeasureOption[]
  /** Every series of the owner (`getLinkableSeries`); linked ones are left out here. */
  readonly linkable: readonly Option[]
}

interface ActionFailure {
  readonly error: unknown
}

type ActionResult = ActionFailure | object

function linkInput(goalId: string, seriesId: string, measureId: string): Record<string, string> {
  return measureId === '' ? { goalId, seriesId } : { goalId, seriesId, promptMeasureId: measureId }
}

function MeasureOptions({
  measures,
}: {
  readonly measures: readonly MeasureOption[]
}): React.JSX.Element {
  return (
    <>
      <option value="">None</option>
      {measures.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ))}
    </>
  )
}

export function LinkedHabits({
  goalId,
  archived,
  links,
  measures,
  linkable,
}: LinkedHabitsProps): React.JSX.Element {
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const [error, setError] = React.useState('')
  const [seriesId, setSeriesId] = React.useState('')
  const [measureId, setMeasureId] = React.useState('')

  const linkedIds = new Set(links.map((l) => l.seriesId))
  const available = linkable.filter((s) => !linkedIds.has(s.id))
  const measureName = new Map(measures.map((m) => [m.id, m.name]))

  function run(action: () => Promise<ActionResult>, fallback: string, onDone?: () => void): void {
    setError('')
    startTransition(async () => {
      const result = await action()
      if ('error' in result) {
        setError(actionErrorText(result.error, fallback))
        return
      }
      onDone?.()
      React.startTransition(() => router.refresh())
    })
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (seriesId === '') {
      setError(CHOOSE_HABIT)
      return
    }
    run(
      () => linkSeries(linkInput(goalId, seriesId, measureId)),
      LINK_FAILED,
      () => {
        setSeriesId('')
        setMeasureId('')
      },
    )
  }

  let footer: React.ReactNode
  if (archived) {
    footer = <p className="text-muted-foreground text-sm">Restore this goal to link habits.</p>
  } else if (links.length >= MAX_LINKS_PER_GOAL) {
    footer = (
      <p className="text-muted-foreground text-sm">
        {`A goal can have ${MAX_LINKS_PER_GOAL} linked habits. Unlink one to add another.`}
      </p>
    )
  } else if (available.length === 0) {
    footer = <p className="text-muted-foreground text-sm">Every habit you have is linked.</p>
  } else {
    footer = (
      <form noValidate aria-label="Link a habit" onSubmit={handleSubmit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField id={`link-${goalId}-habit`} label="Habit">
            {(aria) => (
              <select
                {...aria}
                className={SELECT_CLASS}
                value={seriesId}
                onChange={(e) => setSeriesId(e.target.value)}
              >
                <option value="">Choose a habit</option>
                {available.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField id={`link-${goalId}-measure`} label="Check-in measure (optional)">
            {(aria) => (
              <select
                {...aria}
                className={SELECT_CLASS}
                value={measureId}
                onChange={(e) => setMeasureId(e.target.value)}
              >
                <MeasureOptions measures={measures} />
              </select>
            )}
          </FormField>
        </div>
        <Button type="submit" disabled={pending}>
          Link habit
        </Button>
      </form>
    )
  }

  return (
    <section
      aria-labelledby={`linked-habits-${goalId}`}
      className="bg-card space-y-4 rounded-lg border p-4"
    >
      <h2 id={`linked-habits-${goalId}`} className="text-base font-semibold">
        Linked habits
      </h2>
      {links.length === 0 ? (
        <p className="text-muted-foreground text-sm">No habits linked yet.</p>
      ) : (
        <ul className="divide-border divide-y">
          {links.map((link) => {
            // A prompt measure no longer among the goal's measures reads as none.
            const asks = measureName.get(link.promptMeasureId ?? '')
            const prompt = asks === undefined ? '' : (link.promptMeasureId as string)
            return (
              <li key={link.seriesId} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2">
                <div className="min-w-0 flex-1">
                  <p className="font-medium break-words">{link.title}</p>
                  {asks !== undefined && (
                    <p className="text-muted-foreground text-xs">{`asks for: ${asks}`}</p>
                  )}
                </div>
                {!archived && (
                  <select
                    aria-label={`Check-in measure for ${link.title}`}
                    className={`${SELECT_CLASS} h-11 w-auto`}
                    value={prompt}
                    disabled={pending}
                    onChange={(e) =>
                      run(
                        () => linkSeries(linkInput(goalId, link.seriesId, e.target.value)),
                        LINK_FAILED,
                      )
                    }
                  >
                    <MeasureOptions measures={measures} />
                  </select>
                )}
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  aria-label={`Unlink ${link.title}`}
                  disabled={pending}
                  onClick={() =>
                    run(() => unlinkSeries({ goalId, seriesId: link.seriesId }), UNLINK_FAILED)
                  }
                >
                  Unlink
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {footer}
      <p role="alert" className="text-destructive-text text-sm">
        {error}
      </p>
    </section>
  )
}
