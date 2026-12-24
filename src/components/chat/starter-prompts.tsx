'use client'
import * as React from 'react'
import { Button } from '@/lib/ui'

/** What a new chat offers to ask, in the order shown. */
export const STARTER_PROMPTS: readonly string[] = [
  'Plan my week',
  'Find time for a workout',
  "What's on tomorrow?",
]

const GROUP_LABEL = 'Things to ask Cy'

/** Nothing typed yet, or a starter pressed and left as it was: a press loses no draft. */
export function isStarterDraft(input: string): boolean {
  return input === '' || STARTER_PROMPTS.includes(input)
}

export interface StarterPromptsProps {
  /** Puts the prompt in the composer. It must not send: sending spends tokens. */
  readonly onPick: (prompt: string) => void
}

export function StarterPrompts({ onPick }: StarterPromptsProps): React.JSX.Element {
  return (
    <div role="group" aria-label={GROUP_LABEL} className="flex flex-wrap justify-center gap-2">
      {STARTER_PROMPTS.map((prompt) => (
        <Button
          key={prompt}
          type="button"
          variant="outline"
          onClick={() => onPick(prompt)}
          className="hover:bg-surface-raised hover:text-foreground h-auto min-h-11 rounded-full font-normal whitespace-normal"
        >
          {prompt}
        </Button>
      ))}
    </div>
  )
}
