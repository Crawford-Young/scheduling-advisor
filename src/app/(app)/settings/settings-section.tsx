import * as React from 'react'

interface SettingsSectionProps {
  /** The anchor other pages link to, e.g. `/settings#integrations`. */
  readonly id: string
  readonly title: string
  readonly children: React.ReactNode
}

/** A flat settings group: a small uppercase heading over its rows, no card. */
export function SettingsSection({ id, title, children }: SettingsSectionProps): React.JSX.Element {
  const headingId = `${id}-heading`
  return (
    <section id={id} aria-labelledby={headingId}>
      <h2
        id={headingId}
        className="text-muted-foreground mb-2 text-xs font-medium tracking-wider uppercase"
      >
        {title}
      </h2>
      {children}
    </section>
  )
}
