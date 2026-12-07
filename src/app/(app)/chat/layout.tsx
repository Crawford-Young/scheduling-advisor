import React from 'react'

interface ChatLayoutProps {
  readonly children: React.ReactNode
}

/**
 * Fills the shell's content wrapper. `contain-size` keeps a long history from
 * growing the wrapper past main (it scrolls inside instead), and `data-no-fab`
 * drops the wrapper's desktop fab clearance: the Cy fab is hidden on /chat.
 */
export default function ChatLayout({ children }: ChatLayoutProps): React.JSX.Element {
  return (
    <div data-no-fab className="flex h-full flex-col contain-size">
      {children}
    </div>
  )
}
