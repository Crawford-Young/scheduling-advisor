import { startBackGuard } from '@/lib/back-guard'

// Next runs this file before the page hydrates, so this listener is added before
// the router's and hears the browser's Back first (#799, see `back-guard.ts`).
startBackGuard()
