import * as React from 'react'

interface PanelHeadingProps {
  readonly level: 2 | 3
  readonly children: React.ReactNode
}

/**
 * The headline of a library `EmptyPanel` that is also a heading. The panel puts its
 * `message` inside a `<p>`, where an `<h2>` is invalid HTML and breaks hydration, so
 * the heading is a `span` with the role and level.
 */
export function PanelHeading({ level, children }: PanelHeadingProps): React.JSX.Element {
  return (
    <span role="heading" aria-level={level}>
      {children}
    </span>
  )
}
