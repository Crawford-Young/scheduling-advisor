'use client'

import * as React from 'react'
import { useId, useState } from 'react'
import { Switch } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { usePushSubscription, type PushSubscribeOutcome } from '@/hooks/use-push-subscription'
import { setRemindersEnabled } from '@/server/actions/calendar-prefs'
import { reportError } from '@/lib/report-error'

const DENIED = 'Notifications are blocked for Cybond. Allow them in your settings, then try again.'
const UNSUPPORTED =
  "This browser can't show reminders. On iPhone, add Cybond to your Home Screen first."
const ON_ERROR = "Couldn't turn on reminders. Try again."
const OFF_ERROR = "Couldn't turn off reminders. Try again."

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
 * Settings' "Reminders" row (cybond-specs#5): the `Row` after "Install Cybond"
 * in the Integrations list. Turning it on subscribes this device to push
 * first, straight from the tap (iOS only prompts inside a user gesture), and
 * saves the flag only once that worked. Turning it off clears only the server
 * flag: the device subscription stays for the next time.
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
  const { subscribe } = usePushSubscription()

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
    <Row
      label="Reminders"
      htmlFor={switchId}
      description="Get a notification on this device before an event you set a reminder on."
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
    >
      <p id={messageId} role="status" className="text-muted-foreground text-xs">
        {message}
      </p>
    </Row>
  )
}
