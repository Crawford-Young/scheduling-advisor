import * as React from 'react'
import Image from 'next/image'
import { cn } from '@/lib/utils'

const CY_AVATAR_SRC = '/cy-avatar.png'

export type CyAvatarSize = 'sm' | 'md' | 'fab'

interface CyAvatarProps {
  readonly size: CyAvatarSize
  readonly className?: string
}

// `fab` fills the ChatFab button, which carries the ring and surface itself.
const FRAME_CLASS: Readonly<Record<CyAvatarSize, string>> = {
  sm: 'size-6 border border-accent bg-surface',
  md: 'size-12 border border-accent bg-surface',
  fab: 'size-full',
}

// The largest box each size renders at (sm is also used at size-7), in CSS px,
// so next/image serves a 1x/2x rendition instead of the 448 px master.
const IMAGE_PX: Readonly<Record<CyAvatarSize, number>> = {
  sm: 28,
  md: 48,
  fab: 56,
}

/**
 * Cy's companion avatar (cybond-specs#12): decorative, since every place it
 * appears already names Cy in text. Neither the frame nor the image takes a
 * pointer event, so
 * inside ChatFab every press lands on the button, where the fab's drag
 * detection listens.
 */
export function CyAvatar({ size, className }: CyAvatarProps): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'pointer-events-none inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full select-none',
        FRAME_CLASS[size],
        className,
      )}
    >
      <Image
        src={CY_AVATAR_SRC}
        alt=""
        width={IMAGE_PX[size]}
        height={IMAGE_PX[size]}
        // Above the fold wherever it appears, and can be the LCP (the fab on a
        // sparse page): eager, not lazy. Each size is one small URL every
        // instance shares, so this costs no extra bytes.
        loading="eager"
        draggable={false}
        className="pointer-events-none size-full translate-y-0.5 object-contain select-none"
      />
    </span>
  )
}
