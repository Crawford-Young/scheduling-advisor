import { FEEDBACK_WIDGET_ATTR, captureFeedbackScreenshot } from '@/lib/ui'
import { reportMessage } from '@/lib/report-error'

// Client-safe: the feedback widget's `captureScreenshot` (#673).
//
// html-to-image inlines every <img> by fetching its `src`, and the CSP's
// connect-src refuses a cross-origin one (the Google avatar in the shell). One
// failed image used to reject the whole capture, leaving "Screenshot
// unavailable." So cross-origin images are left out, through the attribute the
// widget's own filter already skips, for the length of the capture only.

const FAILURE_PREFIX = 'Feedback screenshot failed:'

function isCrossOrigin(img: HTMLImageElement): boolean {
  // html-to-image skips data: URLs; a blob: URL carries this page's origin.
  if (img.src === '' || img.src.startsWith('data:')) return false
  // An unparsable src can't be fetched either; leave it out rather than throw
  // before the capture (and its failure log) ever runs.
  try {
    return new URL(img.src).origin !== window.location.origin
  } catch {
    return true
  }
}

/** A failure's name for the log: never its message, which can hold a URL. */
export function screenshotFailureName(error: unknown): string {
  if (error instanceof Error || error instanceof DOMException) return error.name
  // html-to-image rejects with the load event of an image that failed.
  if (error instanceof Event) return `Event(${error.type})`
  return error === null ? 'null' : typeof error
}

/** The viewport as a PNG data URL, without cross-origin images; logs why it failed. */
export async function captureReportScreenshot(): Promise<string> {
  const excluded = Array.from(document.querySelectorAll('img')).filter(
    (img) => !img.hasAttribute(FEEDBACK_WIDGET_ATTR) && isCrossOrigin(img),
  )
  for (const img of excluded) img.setAttribute(FEEDBACK_WIDGET_ATTR, '')
  try {
    return await captureFeedbackScreenshot()
  } catch (error) {
    reportMessage(`${FAILURE_PREFIX} ${screenshotFailureName(error)}`)
    throw error
  } finally {
    for (const img of excluded) img.removeAttribute(FEEDBACK_WIDGET_ATTR)
  }
}
