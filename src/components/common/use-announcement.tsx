'use client'
import * as React from 'react'

interface Announcement {
  /** For a live region, which must be mounted before this has text. */
  readonly announcement: React.JSX.Element | null
  readonly announce: (text: string) => void
  /** Empties the region, only while this text is still what it says. */
  readonly retract: (text: string) => void
}

/** Text for a live region, as a new node each time so that a repeat is read out again; '' clears it. */
export function useAnnouncement(): Announcement {
  const [said, setSaid] = React.useState({ id: 0, text: '' })
  const announce = React.useCallback(
    (text: string) => setSaid(({ id }) => ({ id: id + 1, text })),
    [],
  )
  const retract = React.useCallback(
    (text: string) => setSaid((now) => (now.text === text ? { ...now, text: '' } : now)),
    [],
  )
  return {
    announcement: said.text === '' ? null : <span key={said.id}>{said.text}</span>,
    announce,
    retract,
  }
}
