'use client'
import * as React from 'react'
import { MoreHorizontal, Plus } from 'lucide-react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/lib/ui'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { MODEL_TIER_OPTIONS } from '@/components/chat/model-tier-select'
import type { ModelTier } from '@/lib/chat/model-tier-core'

const OPTIONS_LABEL = 'Chat options'

export interface ChatOptionsMenuProps {
  readonly model: ModelTier
  readonly onModelChange: (tier: ModelTier) => void
  /**
   * The popup folds New chat in here on a phone only (from md it is a header
   * button of its own); the full page has none.
   */
  readonly onNewChat?: () => void
}

/**
 * The chat header's options control at every width: one 44px "⋯" button whose
 * menu holds the model tier (and New chat in the popup on a phone), so the
 * conversation title keeps the header's width.
 */
export function ChatOptionsMenu({
  model,
  onModelChange,
  onNewChat,
}: ChatOptionsMenuProps): React.JSX.Element {
  return (
    <DropdownMenu>
      <IconTooltip label={OPTIONS_LABEL}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={OPTIONS_LABEL}
            className="size-11"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
      </IconTooltip>
      <DropdownMenuContent align="end">
        {onNewChat && (
          <>
            <DropdownMenuItem onSelect={onNewChat}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              New chat
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={model}
          onValueChange={(value) => onModelChange(value as ModelTier)}
        >
          {MODEL_TIER_OPTIONS.map((opt) => (
            <DropdownMenuRadioItem key={opt.value} value={opt.value}>
              {opt.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
