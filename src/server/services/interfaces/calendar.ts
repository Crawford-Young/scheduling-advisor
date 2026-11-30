export interface CalendarEvent {
  id: string
  title: string
  start: Date
  end: Date
  calendarId: string
}

export interface CalendarService {
  getEvents(userId: string, start: Date, end: Date): Promise<CalendarEvent[]>
  createEvent(
    userId: string,
    event: Omit<CalendarEvent, 'id' | 'calendarId'>,
  ): Promise<CalendarEvent>
  deleteEvent(userId: string, eventId: string): Promise<void>
}
