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
  // scroll-mt clears the 8px rise the stagger reveal is still applying when a hash link scrolls here.
  return (
    <section id={id} aria-labelledby={headingId} className="scroll-mt-4">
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
