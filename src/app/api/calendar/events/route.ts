import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { getCalendarService } from '@/server/services'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { z } from 'zod'

const createEventBody = z.object({
  title: z.string().min(1).max(200),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
})

export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return NextResponse.json({ error: 'Too many requests' }, { status: 429 })

  const body: unknown = await req.json()
  const parsed = createEventBody.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: z.flattenError(parsed.error) }, { status: 400 })
  }

  try {
    const service = await getCalendarService()
    const event = await service.createEvent(session.user.id, {
      title: parsed.data.title,
      start: new Date(parsed.data.start),
      end: new Date(parsed.data.end),
    })
    return NextResponse.json({ event })
  } catch (err) {
    if (err instanceof CalendarNotConnectedError) {
      return NextResponse.json({ error: 'calendar_not_connected' }, { status: 403 })
    }
    logger.error({ err, userId: session.user.id }, 'Failed to create calendar event')
    return NextResponse.json({ error: 'Failed to create event' }, { status: 500 })
  }
}
