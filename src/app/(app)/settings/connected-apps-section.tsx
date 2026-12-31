'use client'
import * as React from 'react'
import { useId, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Unplug } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  toast,
} from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { Row } from '@/components/ui-shims/row'
import { firstPartyCopyOf } from '@/components/oauth/first-party-copy'
import { scopeCopyOf } from '@/components/oauth/scope-copy'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { revokeConnection } from '@/server/actions/oauth-connections'
import type { ToolOutcome } from '@/server/mcp/tool'
import type { Connection, ConnectionActivity } from '@/server/oauth/store'
import { SettingsSection } from './settings-section'
import { noticeActionError } from '@/lib/action-error-notice'
import { NOT_FOUND } from '@/lib/refusals'

// Settings → Connected apps (cybond-specs#37, design note §7): one row per
// live grant. Disconnect is its own action, outside the sticky Save. Every
// value renders as text: the client name was cleaned when it registered, the
// activity is fixed vocabulary plus an event id, and no model text reaches it.

const OUTCOME_WORDS: Readonly<Record<ToolOutcome, string>> = {
  ok: 'Done',
  plan_inactive: 'Plan paused',
  missing_scope: 'Not permitted',
  write_blocked: 'Over the change limit',
  invalid_input: 'Invalid request',
  refused: 'Refused',
  error: 'Failed',
}

interface ConnectedAppsSectionProps {
  readonly connections: readonly Connection[]
  /** The viewer's IANA zone (`getViewerTimeZone`). */
  readonly timeZone: string
  readonly use24h: boolean
}

interface Clock {
  readonly timeZone: string
  readonly use24h: boolean
}

/** Intl puts narrow no-break spaces before AM/PM; plain spaces read and match the same. */
function plainSpaces(text: string): string {
  return text.replace(/\s/g, ' ')
}

function formatDate(date: Date, { timeZone }: Clock): string {
  return date.toLocaleDateString('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function formatDateTime(date: Date, { timeZone, use24h }: Clock): string {
  return plainSpaces(
    date.toLocaleString('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: use24h ? 'h23' : 'h12',
    }),
  )
}

export function ConnectedAppsSection({
  connections,
  timeZone,
  use24h,
}: ConnectedAppsSectionProps): React.JSX.Element {
  const clock: Clock = { timeZone, use24h }
  return (
    <SettingsSection
      id="connected-apps"
      title="Connected apps"
      description="Apps you let use your Cybond account."
    >
      {connections.length === 0 ? (
        <EmptyPanel icon={Unplug} title="No apps are connected." className="py-6" />
      ) : (
        <ul className="divide-border divide-y">
          {connections.map((connection) => (
            <ConnectionRow key={connection.grantId} connection={connection} clock={clock} />
          ))}
        </ul>
      )}
    </SettingsSection>
  )
}

interface ConnectionRowProps {
  readonly connection: Connection
  readonly clock: Clock
}

function ConnectionRow({ connection, clock }: ConnectionRowProps): React.JSX.Element {
  const nameId = useId()
  const own = firstPartyCopyOf(connection.scopes)
  // One of Cybond's own goes back to its own ground, whose name says nothing to a person.
  const from = own === null ? `${connection.redirectHost} · ` : ''
  const lastUsed = connection.lastUsedAt ? formatDateTime(connection.lastUsedAt, clock) : 'never'
  return (
    <li aria-labelledby={nameId}>
      <Row
        label={<span id={nameId}>{connection.clientName}</span>}
        description={`${from}Connected ${formatDate(connection.connectedAt, clock)} · Last used ${lastUsed}`}
        trailing={<DisconnectButton connection={connection} />}
      >
        <div className="space-y-2">
          <ul className="text-foreground list-disc space-y-0.5 pl-5 text-sm">
            {scopeCopyOf(connection.scopes).map(({ scope, title }) => (
              <li key={scope}>{title}</li>
            ))}
          </ul>
          {/* Activity lists MCP tool calls, which none of Cybond's own clients make. */}
          {own !== null ? null : <RecentActivity activity={connection.activity} clock={clock} />}
        </div>
      </Row>
    </li>
  )
}

interface RecentActivityProps {
  readonly activity: readonly ConnectionActivity[]
  readonly clock: Clock
}

function RecentActivity({ activity, clock }: RecentActivityProps): React.JSX.Element {
  if (activity.length === 0) {
    return <p className="text-muted-foreground text-xs">No activity yet.</p>
  }
  return (
    <Collapsible className="space-y-1">
      <CollapsibleTrigger asChild>
        <HeldButton type="button" variant="ghost" size="sm" className="-ml-2 min-h-11 px-2">
          {`Recent activity (${activity.length})`}
        </HeldButton>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ol aria-label="Recent activity" className="space-y-1 text-xs">
          {activity.map((entry, index) => (
            // Rows have no id of their own here; order is fixed newest first.
            <li key={index} className="text-muted-foreground flex flex-wrap gap-x-2">
              <time dateTime={entry.at.toISOString()}>{formatDateTime(entry.at, clock)}</time>
              <span className="text-foreground font-mono">{entry.tool}</span>
              <span>{OUTCOME_WORDS[entry.outcome]}</span>
              {entry.targetId ? (
                <span className="font-mono break-all">{entry.targetId}</span>
              ) : null}
            </li>
          ))}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  )
}

interface DisconnectButtonProps {
  readonly connection: Connection
}

function DisconnectButton({ connection }: DisconnectButtonProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  // Generic on purpose: an action's own error text never reaches the page.
  const failure = `Could not disconnect ${connection.clientName}. Try again.`

  function disconnect(): void {
    startTransition(async () => {
      try {
        const result = await revokeConnection(connection.grantId)
        // Not found: it was disconnected elsewhere, which is what was asked for.
        if ('error' in result && result.error !== NOT_FOUND) toast.error(failure)
      } catch (error) {
        // The notice alone, no refresh: nothing ran, and from an older build's
        // tab a refresh reloads the page, dropping the notice and any draft.
        if (noticeActionError(error)) return
        toast.error(failure)
      }
      // Refresh either way, so an app that was already disconnected leaves the list.
      router.refresh()
    })
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <HeldButton
          dimmed
          variant="outline"
          disabled={isPending}
          aria-label={`Disconnect ${connection.clientName}`}
        >
          Disconnect
        </HeldButton>
      </AlertDialogTrigger>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Disconnect ${connection.clientName}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {firstPartyCopyOf(connection.scopes)?.disconnected ??
              'It can no longer see or change your calendar.'}{' '}
            It loses access within a few seconds.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={disconnect}>Disconnect</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
