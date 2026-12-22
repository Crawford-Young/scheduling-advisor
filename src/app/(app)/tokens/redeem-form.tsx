'use client'

import * as React from 'react'
import { useId, useState, useTransition } from 'react'
import { Button, Input, Label, toast } from '@/lib/ui'
import { PROMOTION_CODE_MAX_LENGTH } from '@/lib/schemas/promotion-code'
import { redeemPromotion } from '@/server/actions/promotions'
import { NOTICED, noticeElse } from '@/lib/action-error-notice'

// The action's own copy for a grant that failed; also covers a call that never
// reached it (network, a server error).
const FAILED_MESSAGE = 'Could not redeem the code, try again'

/**
 * The Tokens page's Redeem field (cybond-specs#21): one code, sent to the
 * `redeemPromotion` action. A redeemed code toasts and clears the field (the
 * action refreshes /tokens, so the balance and history update); any refusal
 * shows the action's message in an alert tied to the field.
 */
export function RedeemForm(): React.JSX.Element {
  const fieldId = useId()
  const errorId = useId()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const trimmed = code.trim()
    if (trimmed === '') return
    setError(null)
    startTransition(async () => {
      const result = await redeemPromotion({ code: trimmed }).catch(noticeElse(null))
      // An older build's redeem says so itself; the field's line would only repeat it.
      if (result === NOTICED) return
      if (result === null) {
        setError(FAILED_MESSAGE)
        return
      }
      if ('error' in result) {
        setError(result.error)
        return
      }
      setCode('')
      toast.success('Code redeemed')
    })
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2">
      <Label htmlFor={fieldId}>Promotion code</Label>
      <div className="flex flex-wrap gap-2">
        <Input
          id={fieldId}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          maxLength={PROMOTION_CODE_MAX_LENGTH}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          aria-invalid={error !== null}
          aria-describedby={errorId}
          className="min-h-11 max-w-xs flex-1"
        />
        <Button type="submit" variant="outline" className="min-h-11" disabled={isPending}>
          Redeem
        </Button>
      </div>
      {/* Always mounted and displayed (never display:none, even empty) so it is a
          live region before text arrives; one reserved line, so a message
          shifts nothing below the form. */}
      <p id={errorId} role="alert" className="text-destructive-text min-h-5 text-sm">
        {error}
      </p>
    </form>
  )
}
