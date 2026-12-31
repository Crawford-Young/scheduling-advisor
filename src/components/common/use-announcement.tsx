'use client'
import * as React from 'react'

interface Announcement {
  /** For a live region, which must be mounted before this has text. */
  readonly announcement: React.JSX.Element | null
  readonly announce: (text: string) => void
}

/** Text for a live region, as a new node each time so that a repeat is read out again. */
export function useAnnouncement(): Announcement {
  const [said, setSaid] = React.useState({ id: 0, text: '' })
  const announce = React.useCallback(
    (text: string) => setSaid(({ id }) => ({ id: id + 1, text })),
    [],
  )
  return { announcement: said.id === 0 ? null : <span key={said.id}>{said.text}</span>, announce }
}
