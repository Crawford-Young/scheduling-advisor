'use client'

import * as React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { LinkPendingReporter } from '@/components/layout/nav-progress'
import { isNavPathActive } from '@/lib/app-nav'
import { cn } from '@/lib/utils'

// App-side shim for the library's missing bottom tab bar
// (Crawford-Young/component-library#245). Phones only: a bar fixed to the
// bottom, one equal cell per tab. Its box is --tab-bar-clearance (globals.css:
// the rem-sized --tab-bar-height plus the home-indicator inset, which it pads),
// the same value the (app) shell's bottom inset reads, so the bar starts
// exactly where main ends at any font size. Delete once the library ships its own.

export interface BottomTab {
  readonly label: string
  readonly href: string
  readonly icon: React.ReactNode
  readonly activePrefixes: readonly string[]
}

interface BottomTabBarProps {
  readonly tabs: readonly BottomTab[]
}

export function BottomTabBar({ tabs }: BottomTabBarProps): React.JSX.Element {
  const pathname = usePathname()
  return (
    <nav
      aria-label="Main"
      className="vt-cy-tab-bar bg-background border-border fixed inset-x-0 bottom-0 z-40 h-(--tab-bar-clearance) border-t pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      <ul className="grid h-full" style={{ gridTemplateColumns: `repeat(${tabs.length}, 1fr)` }}>
        {tabs.map((tab) => {
          const current = isNavPathActive(pathname, tab.activePrefixes)
          return (
            <li key={tab.href} className="flex">
              <Link
                href={tab.href}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'focus-visible:ring-ring flex h-full w-full flex-col items-center justify-center gap-1 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
                  current ? 'text-foreground font-semibold' : 'text-muted-foreground',
                )}
              >
                <span aria-hidden="true" className="flex">
                  {tab.icon}
                </span>
                {tab.label}
                <LinkPendingReporter />
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
