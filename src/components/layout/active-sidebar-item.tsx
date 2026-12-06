'use client'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { SidebarItem } from '@/lib/ui'
import { LinkPendingReporter } from '@/components/layout/nav-progress'
import { isNavPathActive } from '@/lib/app-nav'

interface ActiveSidebarItemProps {
  readonly icon: React.ReactNode
  readonly label: string
  readonly href: string
  /** Where else this entry reads as current; defaults to its own route. */
  readonly activePrefixes?: readonly string[]
}

export function ActiveSidebarItem({
  icon,
  label,
  href,
  activePrefixes = [href],
}: ActiveSidebarItemProps): React.JSX.Element {
  const pathname = usePathname()
  const isActive = isNavPathActive(pathname, activePrefixes)
  return (
    <SidebarItem asChild icon={icon} label={label} href={href} isActive={isActive}>
      <Link href={href}>
        <LinkPendingReporter />
      </Link>
    </SidebarItem>
  )
}
