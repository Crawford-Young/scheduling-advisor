'use client'
import * as React from 'react'
import { ArrowLeft, PanelLeft } from 'lucide-react'
import { Button, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/lib/ui'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { CyAvatar } from '@/components/chat/cy-avatar'
import { ModelTierSelect } from '@/components/chat/model-tier-select'
import { ChatOptionsMenu } from '@/components/chat/chat-options-menu'
import type { ModelTier } from '@/lib/chat/model-tiers'

const CONVERSATIONS_LABEL = 'Conversations'

export interface ChatHeaderProps {
  readonly title: string | null
  readonly onBack: () => void
  readonly model: ModelTier
  readonly onModelChange: (tier: ModelTier) => void
  /** Opens the conversation list, a sheet below xl (#801); no button without it. */
  readonly onOpenConversations?: () => void
}

export function ChatHeader({
  title,
  onBack,
  model,
  onModelChange,
  onOpenConversations,
}: ChatHeaderProps): React.JSX.Element {
  const displayTitle = title ?? 'Untitled'
  return (
    <header className="border-border flex h-12 shrink-0 items-center border-b px-4">
      <Button
        variant="ghost"
        size="sm"
        aria-label="Back to reflections"
        onClick={onBack}
        className="h-8 w-auto gap-1 px-2 max-md:h-11"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        <span className="text-xs">Reflections</span>
      </Button>
      {onOpenConversations && (
        <IconTooltip label={CONVERSATIONS_LABEL}>
          <Button
            variant="ghost"
            size="icon"
            aria-label={CONVERSATIONS_LABEL}
            onClick={onOpenConversations}
            className="size-8 max-md:size-11 xl:hidden"
          >
            <PanelLeft className="h-4 w-4" aria-hidden="true" />
          </Button>
        </IconTooltip>
      )}
      <div className="flex min-w-0 flex-1 items-center justify-center gap-2 px-4">
        {/* Hidden below sm, where the list button needs its room, as in the popup header. */}
        <CyAvatar size="sm" className="max-sm:hidden" />
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              {/* The conversation title is the /chat/<id> page heading. On a phone
                  it wraps to two lines rather than losing words to an ellipsis. */}
              <h1 className="text-foreground min-w-0 text-sm font-medium max-md:line-clamp-2 max-md:leading-tight max-md:break-words md:truncate">
                {displayTitle}
              </h1>
            </TooltipTrigger>
            <TooltipContent>{displayTitle}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
      {/* Phones get the picker in a menu, so the title keeps the header's width. */}
      <div className="max-md:hidden">
        <ModelTierSelect value={model} onChange={onModelChange} />
      </div>
      <div className="md:hidden">
        <ChatOptionsMenu model={model} onModelChange={onModelChange} />
      </div>
    </header>
  )
}
