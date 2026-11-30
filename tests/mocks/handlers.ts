import { http, HttpResponse } from 'msw'

export const handlers = [
  http.post('/api/calendar/events', async ({ request }) => {
    const body = (await request.json()) as { title: string; start: string; end: string }
    return HttpResponse.json({
      event: {
        id: 'new-evt-' + Date.now(),
        title: body.title,
        start: body.start,
        end: body.end,
        calendarId: 'primary',
      },
    })
  }),

  http.post('/api/push', () => {
    return HttpResponse.json({ success: true })
  }),

  http.post('/api/chat', () =>
    HttpResponse.text('0:"Hello!"\n', {
      headers: { 'content-type': 'text/event-stream' },
    }),
  ),
]
