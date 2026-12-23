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
// The side padding keeps the fields and the X out of a landscape phone's notch.
const PANEL_CLASS =
  'h-dvh w-full max-w-none gap-0 p-0 pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] sm:max-w-lg sm:pl-0'
// The library's X is a bare 16px icon: here it gets a 44px target, level with the title.
const CLOSE_TARGET_CLASS =
  '[&>button]:right-[calc(0.5rem+env(safe-area-inset-right))] [&>button]:top-2 [&>button]:flex [&>button]:size-11 [&>button]:items-center [&>button]:justify-center'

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
  /** For a sheet opened from code: hands focus back, since Radix knows no trigger. */
  readonly onCloseAutoFocus?: (event: Event) => void
  readonly children: React.ReactNode
}

// What focus can land on as the sheet opens.
const FIRST_FIELD_SELECTOR = ['input:not([type="hidden"])', 'textarea', 'select', 'button']
  .map((field) => `${field}:not([disabled])`)
  .join(', ')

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
  onCloseAutoFocus,
  children,
}: FormSheetProps): React.JSX.Element {
  const formId = React.useId()
  const formRef = React.useRef<HTMLFormElement>(null)
  const close = (): void => onOpenChange(false)
  // Radix focuses the first thing it finds, which is the X: typing would be lost
  // and a space would close the sheet. The first field takes focus instead.
  function focusFirstField(event: Event): void {
    const field = formRef.current?.querySelector<HTMLElement>(FIRST_FIELD_SELECTOR)
    if (field == null) return
    event.preventDefault()
    field.focus()
    // As a dialog does: typing replaces the title it opens on.
    if (field instanceof HTMLInputElement) field.select()
  }
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        data-form-sheet
        className={cn(PANEL_CLASS, CLOSE_TARGET_CLASS)}
        onOpenAutoFocus={focusFirstField}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <SheetHeader className="border-border border-b py-4 pr-14 pl-6 text-left">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <form
          ref={formRef}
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
