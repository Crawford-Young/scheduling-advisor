import * as React from 'react'

interface SettingsSectionProps {
  /** The anchor other pages link to, e.g. `/settings#integrations`. */
  readonly id: string
  readonly title: string
  /** One line under the heading saying what the section is for; also describes the section. */
  readonly description?: string
  readonly children: React.ReactNode
}

/** A flat settings group: a small uppercase heading over its rows, no card. */
export function SettingsSection({
  id,
  title,
  description,
  children,
}: SettingsSectionProps): React.JSX.Element {
  const headingId = `${id}-heading`
  const descriptionId = description ? `${id}-description` : undefined
  // scroll-mt clears the 8px rise the stagger reveal is still applying when a hash link scrolls here.
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      aria-describedby={descriptionId}
      className="scroll-mt-4"
    >
      <h2
        id={headingId}
        className="text-muted-foreground mb-2 text-xs font-medium tracking-wider uppercase"
      >
        {title}
      </h2>
      {description ? (
        <p id={descriptionId} className="text-muted-foreground mb-1 text-sm">
          {description}
        </p>
      ) : null}
      {children}
    </section>
  )
}
