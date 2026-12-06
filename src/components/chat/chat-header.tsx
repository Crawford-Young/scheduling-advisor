'use client'
import * as React from 'react'
import { ArrowLeft } from 'lucide-react'
import { Button, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/lib/ui'
import { CyAvatar } from '@/components/chat/cy-avatar'
import { ModelTierSelect } from '@/components/chat/model-tier-select'
import type { ModelTier } from '@/lib/chat/model-tiers'

export interface ChatHeaderProps {
  readonly title: string | null
  readonly onBack: () => void
  readonly model: ModelTier
  readonly onModelChange: (tier: ModelTier) => void
}

export function ChatHeader({
  title,
  onBack,
  model,
  onModelChange,
}: ChatHeaderProps): React.JSX.Element {
  const displayTitle = title ?? 'Untitled'
  return (
    <header className="border-border flex h-12 shrink-0 items-center border-b px-4">
      <Button
        variant="ghost"
        size="sm"
        aria-label="Back to reflections"
        onClick={onBack}
        className="h-8 w-auto gap-1 px-2"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        <span className="text-xs">Reflections</span>
      </Button>
      <div className="flex min-w-0 flex-1 items-center justify-center gap-2 px-4">
        <CyAvatar size="sm" />
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              {/* The conversation title is the /chat/<id> page heading. */}
              <h1 className="text-foreground min-w-0 truncate text-sm font-medium">
                {displayTitle}
              </h1>
            </TooltipTrigger>
            <TooltipContent>{displayTitle}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
      <ModelTierSelect value={model} onChange={onModelChange} />
    </header>
  )
}
