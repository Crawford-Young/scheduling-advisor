'use client'

import * as React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { LinkPendingReporter } from '@/components/layout/nav-progress'
import { isNavPathActive } from '@/lib/app-nav'
import { BottomNav, BottomNavItem } from '@/lib/ui'

export interface BottomTab {
  readonly label: string
  readonly href: string
  readonly icon: React.ReactNode
  readonly activePrefixes: readonly string[]
}

interface BottomTabBarProps {
  readonly tabs: readonly BottomTab[]
}

/**
 * The phone tab bar: the library's `BottomNav` with this app's routes. Its box is
 * --tab-bar-clearance (globals.css: the rem-sized --tab-bar-height plus the
 * home-indicator inset, which the bar pads), the same value the (app) shell's bottom
 * inset reads, so the bar starts exactly where main ends at any font size.
 */
export function BottomTabBar({ tabs }: BottomTabBarProps): React.JSX.Element {
  const pathname = usePathname()
  return (
    <BottomNav aria-label="Main" className="h-(--tab-bar-clearance)">
      {tabs.map((tab) => (
        <BottomNavItem
          key={tab.href}
          asChild
          icon={tab.icon}
          label={tab.label}
          isActive={isNavPathActive(pathname, tab.activePrefixes)}
        >
          <Link href={tab.href}>
            <LinkPendingReporter />
          </Link>
        </BottomNavItem>
      ))}
    </BottomNav>
  )
}
