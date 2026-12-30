'use client'

import { Button, Input } from '@/lib/ui'

export interface DenyReasonFormProps {
  readonly reason: string
  readonly onReasonChange: (reason: string) => void
  readonly onCancel: () => void
  readonly onSend: () => void
  /** Deny was pressed from the keyboard. A tap would open the phone's keyboard. */
  readonly takesFocus: boolean
  /** Holds both buttons, and Enter with them, while an answer is on its way. */
  readonly disabled?: boolean
}

/**
 * The "Why not?" step of a card that was denied. A real form, so that Enter in
 * the field sends as the Send button does, and an input method's own Enter
 * doesn't.
 */
export function DenyReasonForm({
  reason,
  onReasonChange,
  onCancel,
  onSend,
  takesFocus,
  disabled = false,
}: DenyReasonFormProps): React.JSX.Element {
  return (
    <form
      className="mt-3 space-y-2"
      onSubmit={(e) => {
        e.preventDefault()
        onSend()
      }}
    >
      <Input
        // Focus goes to the question, and Cancel hands it back to Deny.
        autoFocus={takesFocus}
        value={reason}
        onChange={(e) => onReasonChange(e.target.value)}
        placeholder="Why not? (optional)"
        aria-label="Why not? (optional)"
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={disabled}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={disabled}>
          Send
        </Button>
      </div>
    </form>
  )
}
