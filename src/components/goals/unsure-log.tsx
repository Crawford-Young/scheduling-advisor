'use client'

import * as React from 'react'
import { UnsureNotice } from '@/components/forms/unsure-save'

/** A log that may or may not be stored: a second one could store the value twice. */
export const UNSURE_LOG = "We couldn't tell if this was logged. Reload to see."

/** A delete that may or may not be done: its row sends nothing more. */
export const UNSURE_DELETE = "We couldn't tell if this was deleted. Reload to see."

/** `UnsureSave` for a new value, which has nothing stored to change again. */
export function UnsureLog(): React.JSX.Element {
  return <UnsureNotice text={UNSURE_LOG} />
}

/** The same for a deleted entry. */
export function UnsureDelete(): React.JSX.Element {
  return <UnsureNotice text={UNSURE_DELETE} />
}
