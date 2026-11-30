export interface CalendarEvent {
  id: string
  title: string
  start: Date
  end: Date
  calendarId: string
}

export interface CalendarService {
  createEvent(
    userId: string,
    event: Omit<CalendarEvent, 'id' | 'calendarId'>,
  ): Promise<CalendarEvent>
}
