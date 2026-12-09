import pino from 'pino'
import { LOG_SERIALIZERS } from '@/lib/log-error'

// Errors are logged through LOG_SERIALIZERS (src/lib/log-error.ts): a failed
// query never writes its statement or bound values to a log line.
export const logger = pino({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  serializers: LOG_SERIALIZERS,
  ...(process.env.NODE_ENV !== 'production' && {
    transport: { target: 'pino-pretty', options: { colorize: true } },
  }),
})
