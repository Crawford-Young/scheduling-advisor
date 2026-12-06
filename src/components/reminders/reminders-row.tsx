'use client'

import * as React from 'react'
import { useEffect, useId, useState } from 'react'
import { Switch } from '@/lib/ui'
import {
  usePushSubscription,
  type PushDeviceState,
  type PushSubscribeOutcome,
} from '@/hooks/use-push-subscription'
import { setRemindersEnabled } from '@/server/actions/calendar-prefs'
import { reportError } from '@/lib/report-error'

const DENIED = 'Notifications are blocked for Cybond. Allow them in your settings, then try again.'
const UNSUPPORTED =
  "This browser can't show reminders. On iPhone, add Cybond to your Home Screen first."
const NOT_HERE =
  'Reminders are on for your account but not on this device. Turn on to get them here.'
const ON_ERROR = "Couldn't turn on reminders. Try again."
const OFF_ERROR = "Couldn't turn off reminders. Try again."

const DEVICE_MESSAGES: Readonly<Record<Exclude<PushDeviceState, 'active'>, string>> = {
  inactive: NOT_HERE,
  denied: DENIED,
  unsupported: UNSUPPORTED,
}

const SUBSCRIBE_MESSAGES: Readonly<Record<Exclude<PushSubscribeOutcome, 'subscribed'>, string>> = {
  denied: DENIED,
  unsupported: UNSUPPORTED,
  failed: ON_ERROR,
}

interface RemindersRowProps {
  readonly initialEnabled: boolean
  readonly vapidPublicKey: string
}

/**
 * Settings' "Reminders" row (cybond-specs#5), a plain row in the Integrations
 * card beside "Install Cybond". Turning it on subscribes this device to push
 * first, straight from the tap (iOS only prompts inside a user gesture), and
 * saves the flag only once that worked. Turning it off clears only the server
 * flag: the device subscription stays for the next time. The flag is per
 * account but the subscription per device, so when the flag is on and this
 * device is not subscribed (or permission was revoked) the switch reads Off
 * here with a hint; turning it on subscribes this device and leaves the other
 * devices alone.
 */
export function RemindersRow({
  initialEnabled,
  vapidPublicKey,
}: RemindersRowProps): React.JSX.Element {
  const labelId = useId()
  const descriptionId = useId()
  const messageId = useId()
  const [enabled, setEnabled] = useState(initialEnabled)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const [device, setDevice] = useState<PushDeviceState | null>(null)
  const { subscribe, deviceState } = usePushSubscription()

  useEffect(() => {
    if (!initialEnabled) return
    let cancelled = false
    deviceState().then(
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
    } catch (error) {
      reportError(error)
      setMessage(failure)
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

  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="space-y-1">
        <p id={labelId} className="font-medium">
          Reminders
        </p>
        <p id={descriptionId} className="text-muted-foreground text-sm">
          Get a notification on this device before an event you set a reminder on.
        </p>
        <p id={messageId} role="status" className="text-muted-foreground text-sm">
          {message || (missingHere ? DEVICE_MESSAGES[device] : '')}
        </p>
      </div>
      <Switch
        aria-labelledby={labelId}
        aria-describedby={`${descriptionId} ${messageId}`}
        aria-disabled={pending}
        checked={enabled && !missingHere}
        onCheckedChange={handleCheckedChange}
      />
    </div>
  )
}
