'use client'

import * as React from 'react'
import { useEffect, useId, useState } from 'react'
import { Switch } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import {
  usePushSubscription,
  type PushDeviceState,
  type PushSubscribeOutcome,
} from '@/hooks/use-push-subscription'
import { setRemindersEnabled } from '@/server/actions/calendar-prefs'
import { reportError } from '@/lib/report-error'
import { noticeActionError } from '@/lib/action-error-notice'

const DENIED = 'Notifications are blocked for Cybond. Allow them in your settings, then try again.'
const UNSUPPORTED =
  "This browser can't show reminders. On iPhone, add Cybond to your Home Screen first."
const NOT_HERE =
  'Reminders are on for your account but not on this device. Turn them off and on again to get them here.'
const UNAVAILABLE = "Can't reach this browser's notifications right now. Reload and try again."
const ON_ERROR = "Couldn't turn on reminders. Try again."
const OFF_ERROR = "Couldn't turn off reminders. Try again."

const DEVICE_MESSAGES: Readonly<Record<Exclude<PushDeviceState, 'active'>, string>> = {
  inactive: NOT_HERE,
  denied: DENIED,
  unsupported: UNSUPPORTED,
  unavailable: UNAVAILABLE,
}

/** `noticed` has none: its notice already told the person what to do. */
const SUBSCRIBE_MESSAGES: Readonly<
  Record<Exclude<PushSubscribeOutcome, 'subscribed' | 'noticed'>, string>
> = {
  denied: DENIED,
  unsupported: UNSUPPORTED,
  unavailable: UNAVAILABLE,
  failed: ON_ERROR,
}

/**
 * Reports `error`, as the row reports every failure, and shows the shared
 * notice when it has one.
 */
function reportAndNotice(error: unknown): void {
  reportError(error)
  noticeActionError(error)
}

interface RemindersRowProps {
  readonly initialEnabled: boolean
  readonly vapidPublicKey: string
}

/**
 * Settings' "Reminders" row (cybond-specs#5): the `Row` after "Install Cybond"
 * in the Integrations list. Turning it on subscribes this device to push
 * first, straight from the tap (iOS only prompts inside a user gesture), and
 * saves the flag only once that worked. Turning it off clears the server flag,
 * then unsubscribes this device if it has a subscription. The switch shows the
 * ACCOUNT flag, so turning reminders off always works from any device; when
 * the flag is on but this device is not subscribed (or permission was revoked,
 * or push is unsupported) a hint under the row says so.
 */
export function RemindersRow({
  initialEnabled,
  vapidPublicKey,
}: RemindersRowProps): React.JSX.Element {
  const switchId = useId()
  const descriptionId = useId()
  const messageId = useId()
  const [enabled, setEnabled] = useState(initialEnabled)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const [device, setDevice] = useState<PushDeviceState | null>(null)
  const { subscribe, unsubscribe, deviceState } = usePushSubscription()

  useEffect(() => {
    if (!initialEnabled) return
    let cancelled = false
    deviceState(vapidPublicKey).then(
      (state) => {
        if (!cancelled) setDevice(state)
      },
      (error: unknown) => reportError(error),
    )
    return () => {
      cancelled = true
    }
    // The device state is read once on mount; the hook's functions are not stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialEnabled])

  const missingHere = enabled && device !== null && device !== 'active'

  async function turn(on: boolean): Promise<void> {
    const failure = on ? ON_ERROR : OFF_ERROR
    try {
      if (on) {
        // The first call in the tap: it opens the permission prompt.
        const outcome = await subscribe(vapidPublicKey)
        if (outcome === 'noticed') return
        if (outcome !== 'subscribed') {
          setMessage(SUBSCRIBE_MESSAGES[outcome])
          return
        }
      }
      const result = await setRemindersEnabled({ enabled: on })
      if ('error' in result) {
        setMessage(failure)
        return
      }
      setEnabled(on)
      if (on) setDevice('active')
      // The flag is already off, so nothing is sent; a failed unsubscribe (a throw, or
      // the hook rejecting on an `{ error }` answer) is only reported, with the update
      // notice when the tab runs an older build.
      if (!on) await unsubscribe().catch(reportAndNotice)
    } catch (error) {
      reportError(error)
      if (!noticeActionError(error)) setMessage(failure)
    } finally {
      setPending(false)
    }
  }

  function handleCheckedChange(checked: boolean): void {
    if (pending) return
    setPending(true)
    setMessage('')
    void turn(checked)
  }

  const text = message || (missingHere ? DEVICE_MESSAGES[device] : '')

  // The live region sits outside the Row's children: it has to exist before
  // its text appears, and while empty it stays out of flow (sr-only) so the
  // Row does not wrap an empty line and its gap under the switch.
  return (
    <div>
      <Row
        label="Reminders"
        htmlFor={switchId}
        description="Notifies this device before events with a reminder."
        descriptionId={descriptionId}
        trailing={
          <Switch
            id={switchId}
            aria-describedby={`${descriptionId} ${messageId}`}
            aria-disabled={pending}
            checked={enabled}
            onCheckedChange={handleCheckedChange}
          />
        }
      />
      <p
        id={messageId}
        role="status"
        className={text ? 'text-muted-foreground pb-2 text-xs' : 'sr-only'}
      >
        {text}
      </p>
    </div>
  )
}
