'use client'
import * as React from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/lib/ui'
import type { ModelTier } from '@/lib/chat/model-tier-core'
import { cn } from '@/lib/utils'

/**
 * Tier options with multiplier-suffixed labels. The labels are authored here
 * (not derived from `MODEL_TIERS`) so this client component never value-imports
 * `@/lib/chat/model-tiers` — that module eagerly builds Anthropic clients via
 * `@/env`, which would drag env validation into the browser bundle.
 */
const MODEL_TIER_OPTIONS: readonly { readonly value: ModelTier; readonly label: string }[] = [
  { value: 'sonnet', label: 'Sonnet ×1' },
  { value: 'opus', label: 'Opus ×2' },
]

export interface ModelTierSelectProps {
  readonly value: ModelTier
  readonly onChange: (tier: ModelTier) => void
  readonly disabled?: boolean
  /** Sized to its label in small text, for a header too narrow for the fixed width. */
  readonly compact?: boolean
}

export function ModelTierSelect({
  value,
  onChange,
  disabled,
  compact = false,
}: ModelTierSelectProps): React.JSX.Element {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as ModelTier)} disabled={disabled}>
      <SelectTrigger
        aria-label="Model"
        className={cn('h-8', compact ? 'w-auto gap-1 px-2 text-xs' : 'w-[8.5rem]')}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {MODEL_TIER_OPTIONS.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
