import * as React from 'react'
import { Star } from 'lucide-react'
import { Card, CardHeader, CardContent } from '@/lib/ui'
import { cn } from '@/lib/utils'

const RATING_SCALE = 5

export interface CompletedReflectionCardProps {
  readonly scheduledAt: Date
  readonly rating: number | null
  readonly reflectionText: string | null
}

export function CompletedReflectionCard({
  scheduledAt,
  rating,
  reflectionText,
}: CompletedReflectionCardProps): React.JSX.Element {
  const formattedDate = scheduledAt.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })

  return (
    <Card>
      <CardHeader>
        <span className="font-medium">{formattedDate}</span>
      </CardHeader>
      <CardContent>
        {rating !== null ? (
          <div
            role="img"
            aria-label={`Rating: ${rating} out of ${RATING_SCALE}`}
            className="mb-4 flex gap-0.5"
          >
            {Array.from({ length: RATING_SCALE }).map((_, index) => (
              <Star
                key={index}
                aria-hidden="true"
                className={cn('size-4', index < rating && 'fill-current')}
              />
            ))}
          </div>
        ) : (
          <p className="mb-4">No rating.</p>
        )}

        {reflectionText !== null ? (
          <p>{reflectionText}</p>
        ) : (
          <p className="text-muted-foreground">No notes left.</p>
        )}
      </CardContent>
    </Card>
  )
}
