'use client'
import { z } from 'zod'
import { useState } from 'react'
import { usePathname } from 'next/navigation'
import { HTTP_UNAUTHORIZED, redirectToLogin } from '@/lib/login-callback'
import { Card, CardHeader, CardContent, Button } from '@/lib/ui'
import { connectGoogleCalendar } from '@/server/actions/google-calendar'

export const scheduleSuggestionPropsSchema = z.object({
  taskId: z.uuid(),
  taskTitle: z.string(),
  slots: z.array(
    z.object({
      start: z.string(),
      end: z.string(),
      label: z.string(),
    }),
  ),
})

export type ScheduleSuggestionProps = z.infer<typeof scheduleSuggestionPropsSchema>

// Generic on purpose: the route's own error text never reaches the page.
const SLOT_ERROR = "Couldn't add that slot to your calendar. Try again."

export function ScheduleSuggestion({ taskTitle, slots }: ScheduleSuggestionProps) {
  const pathname = usePathname()
  const [accepted, setAccepted] = useState<string | null>(null)
  const [rejected, setRejected] = useState<Set<string>>(new Set())
  const [needsConnect, setNeedsConnect] = useState(false)
  const [failed, setFailed] = useState(false)

  async function acceptSlot(start: string, end: string) {
    setFailed(false)
    let res: Response
    try {
      res = await fetch('/api/calendar/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: taskTitle, start, end }),
      })
    } catch {
      setFailed(true)
      return
    }
    if (res.ok) {
      setAccepted(start)
      return
    }
    // Signed out (the proxy's 401, #461): trying again cannot work, so the
    // person signs in and comes back to this page.
    if (res.status === HTTP_UNAUTHORIZED) {
      redirectToLogin()
      return
    }
    if (res.status === 403) {
      const body: unknown = await res.json().catch(() => null)
      if (
        typeof body === 'object' &&
        body !== null &&
        (body as { error?: string }).error === 'calendar_not_connected'
      ) {
        setNeedsConnect(true)
        return
      }
    }
    setFailed(true)
  }

  function rejectSlot(start: string) {
    setRejected((prev) => new Set([...prev, start]))
  }

  const activeSlots = slots.filter((s) => !rejected.has(s.start) && s.start !== accepted)

  return (
    <Card>
      <CardHeader>
        <p className="font-medium">Schedule: {taskTitle}</p>
        <p className="text-muted-foreground text-sm">Choose a time slot</p>
      </CardHeader>
      <CardContent className="space-y-2">
        {needsConnect ? (
          <div className="space-y-2">
            <p className="text-muted-foreground text-sm">Connect Google Calendar to add events.</p>
            <Button size="sm" onClick={() => void connectGoogleCalendar(pathname)}>
              Connect Google Calendar
            </Button>
          </div>
        ) : accepted ? (
          <p role="status" className="text-success-text text-sm">
            Scheduled! Added to your calendar.
          </p>
        ) : activeSlots.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            All slots skipped — ask me for more options.
          </p>
        ) : (
          <>
            {failed && (
              <p role="alert" className="text-destructive-text text-sm">
                {SLOT_ERROR}
              </p>
            )}
            {activeSlots.map((slot) => (
              <div
                key={slot.start}
                className="flex items-center justify-between rounded-md border p-3"
              >
                <span className="text-sm">{slot.label}</span>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => void acceptSlot(slot.start, slot.end)}>
                    Accept
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => rejectSlot(slot.start)}>
                    Skip
                  </Button>
                </div>
              </div>
            ))}
          </>
        )}
      </CardContent>
    </Card>
  )
}
