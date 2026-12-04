'use client'
import * as React from 'react'
import { Button } from '@/lib/ui'

interface OpenChatButtonProps {
  readonly label: string
  readonly className?: string
  /** Text placed in Cy's composer when the chat opens (`ChatPopup` reads `detail.prefill`). */
  readonly prefill?: string
}

export function OpenChatButton({
  label,
  className,
  prefill,
}: OpenChatButtonProps): React.JSX.Element {
  function handleClick() {
    window.dispatchEvent(new CustomEvent('open-chat', { detail: { prefill } }))
  }

  return (
    <Button type="button" variant="default" onClick={handleClick} className={className}>
      {label}
    </Button>
  )
}
