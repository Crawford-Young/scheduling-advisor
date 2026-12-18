export class CalendarNotConnectedError extends Error {
  constructor() {
    super('calendar_not_connected')
    this.name = 'CalendarNotConnectedError'
  }
}

/**
 * Google's OAuth token endpoint refused a refresh for a reason other than a revoked grant
 * (a 400 or a 5xx). It carries no HTTP status of its own, so a caller classifying Google
 * Calendar statuses never mistakes the token endpoint's for the Calendar API's (#753).
 */
export class GoogleTokenRefreshError extends Error {
  constructor(cause: unknown) {
    super('google_token_refresh_failed', { cause })
    this.name = 'GoogleTokenRefreshError'
  }
}
