import { googleErrorFields, type GoogleErrorFields } from '@/lib/google-error'
import { outlookErrorFields, type OutlookErrorFields } from '@/lib/outlook-error'

export type ImportErrorFields = GoogleErrorFields & OutlookErrorFields

/** What a log may say of a failed import, whichever provider refused: nothing else of the error. */
export function importErrorFields(error: unknown): ImportErrorFields {
  return { ...googleErrorFields(error), ...outlookErrorFields(error) }
}
