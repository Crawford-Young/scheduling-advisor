// What a create form's submit calls, shared by the pages that open one. Every
// call goes through `sendTry` with its `kind`; the caller words the failure.
import type { EventFormValues } from '@/components/forms/event-form-dialog'
import { createEventOnce, type CreateForm, type CreateKind } from '@/components/forms/create-once'
import {
  toRepeatOnCreateInputs,
  toSeriesSubmitInput,
  type EventCreateInput,
} from '@/components/forms/event-form-submit'
import { createEvents } from '@/server/actions/chat-mutations'
import { createSeries } from '@/server/actions/series'

export interface PreparedCreate {
  readonly kind: CreateKind
  readonly save: () => Promise<object>
}

/** One-off creates: several in ONE createEvents call, a single one via createEvent. */
export function prepareOneOffs(
  form: CreateForm,
  inputs: readonly Partial<EventCreateInput>[],
): PreparedCreate {
  if (inputs.length > 1) {
    const { duplicateOf } = form
    const events = inputs.map((input) => ({ ...input, duplicateOf }))
    return { kind: 'events', save: () => createEvents({ events }) }
  }
  return { kind: 'event', save: () => createEventOnce(form, inputs[0]!) }
}

/**
 * A repeating submit makes a series; any other makes one event, or one per
 * "Copy to other days" day (cybond-specs#19).
 */
export function prepareCreate(form: CreateForm, values: EventFormValues): PreparedCreate {
  if (!values.recurrence) return prepareOneOffs(form, toRepeatOnCreateInputs(values))
  const input = toSeriesSubmitInput({ ...values, seriesId: form.seriesId })
  const { duplicateOf } = form
  return { kind: 'series', save: () => createSeries({ ...input, duplicateOf }) }
}
