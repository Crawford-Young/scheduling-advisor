'use client'
import React from 'react'
import { Sidebar, type SidebarProps } from '@/lib/ui'

/** Same key the library's own (uncontrolled) persistence uses. */
const STORAGE_KEY = 'sidebar-collapsed'
/** Below Tailwind's `md` breakpoint (768 px). */
const PHONE_QUERY = '(max-width: 767px)'

/** The user's explicit choice when storage is unwritable (null = none made). */
let memoryChoice: boolean | null = null
const listeners = new Set<() => void>()

function readStoredChoice(): boolean | null {
  if (memoryChoice !== null) return memoryChoice
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw === 'true' ? true : raw === 'false' ? false : null
  } catch {
    return null
  }
}

function isPhoneWidth(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches
}

function getSnapshot(): boolean {
  return readStoredChoice() ?? isPhoneWidth()
}

// Server render (and hydration pass) is expanded, as before this component existed.
function getServerSnapshot(): boolean {
  return false
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  const mql = typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : null
  mql?.addEventListener('change', onChange)
  return () => {
    listeners.delete(onChange)
    mql?.removeEventListener('change', onChange)
  }
}

function persistChoice(collapsed: boolean): void {
  memoryChoice = collapsed
  try {
    localStorage.setItem(STORAGE_KEY, String(collapsed))
  } catch {
    // memoryChoice carries the choice for this page load
  }
  listeners.forEach((notify) => notify())
}

/** Test seam: forget the in-memory choice. */
export function resetResponsiveSidebarForTests(): void {
  memoryChoice = null
}

export interface ResponsiveSidebarProps extends Omit<SidebarProps, 'collapsed'> {
  /**
   * Footer for the collapsed (`w-14`) rail. The library Sidebar has no collapsed footer
   * slot, so this component swaps it in, the way the library swaps `collapsedHeader`.
   */
  readonly collapsedFooter?: React.ReactNode
}

/**
 * The library Sidebar, controlled: a stored choice wins, otherwise collapsed below `md`.
 * Browser state is read through useSyncExternalStore so SSR/hydration stay expanded.
 */
export function ResponsiveSidebar({
  collapsedFooter,
  ...props
}: ResponsiveSidebarProps): React.JSX.Element {
  const collapsed = React.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  return (
    <Sidebar
      {...props}
      footer={collapsed && collapsedFooter !== undefined ? collapsedFooter : props.footer}
      collapsed={collapsed}
      onCollapsedChange={(next) => {
        persistChoice(next)
        props.onCollapsedChange?.(next)
      }}
    />
  )
}
