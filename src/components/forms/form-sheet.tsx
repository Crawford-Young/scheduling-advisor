'use client'

import * as React from 'react'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/lib/ui'
import { cn } from '@/lib/utils'

// The whole screen on a phone, a panel from `sm` up. `dvh` keeps the footer above a
// phone browser's own bars, which `h-full` on a fixed panel runs under.
const PANEL_CLASS = 'h-dvh w-full max-w-none gap-0 p-0 sm:max-w-lg'
// The library's X is a bare 16px icon: here it gets a 44px target, level with the title.
const CLOSE_TARGET_CLASS =
  '[&>button]:right-2 [&>button]:top-2 [&>button]:flex [&>button]:size-11 [&>button]:items-center [&>button]:justify-center'

export interface FormSheetFooter {
  readonly formId: string
  readonly close: () => void
}

export interface FormSheetProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onSubmit: (event: React.FormEvent<HTMLFormElement>) => void
  readonly title: string
  readonly description: string
  /** The buttons: outside the form element, so a submit names it with `form={formId}`. */
  readonly footer: (context: FormSheetFooter) => React.ReactNode
  readonly children: React.ReactNode
}

/**
 * A long form in a panel at the window's right edge: the header and the footer
 * stay in place and the fields scroll between them. As the library's `FormDialog`,
 * which stops at 85% of the window's height.
 */
export function FormSheet({
  open,
  onOpenChange,
  onSubmit,
  title,
  description,
  footer,
  children,
}: FormSheetProps): React.JSX.Element {
  const formId = React.useId()
  const close = (): void => onOpenChange(false)
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className={cn(PANEL_CLASS, CLOSE_TARGET_CLASS)}>
        <SheetHeader className="border-border border-b py-4 pr-14 pl-6 text-left">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <form
          id={formId}
          onSubmit={onSubmit}
          noValidate
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 py-4"
        >
          {children}
        </form>
        <SheetFooter className="border-border border-t px-6 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {footer({ formId, close })}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
FormSheet.displayName = 'FormSheet'
