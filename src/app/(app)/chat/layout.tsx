import React from 'react'

interface ChatLayoutProps {
  readonly children: React.ReactNode
}

/**
 * Fills the shell's content wrapper. `contain-size` keeps a long history from
 * growing the wrapper past main (it scrolls inside instead), and `data-no-fab`
 * drops the wrapper's desktop fab clearance: the Cy fab is hidden on /chat.
 * In a window under 25rem tall the messages would get almost nothing, so the
 * chat keeps a minimum height and the page scrolls.
 */
export default function ChatLayout({ children }: ChatLayoutProps): React.JSX.Element {
  return (
    <div data-no-fab className="flex h-full flex-col contain-size [@media(height<25rem)]:min-h-64">
      {children}
    </div>
  )
}
