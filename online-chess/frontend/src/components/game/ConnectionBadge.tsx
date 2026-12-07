import { ServerIcon, SignalIcon } from '@/components/icons'
import type { ConnectionStatus } from '@/lib/socket'
import type { GatewayChoice } from '@/lib/gateway'

interface Props {
  status: ConnectionStatus
  attempt: number
  reconnects: number
  gateway: string | null
  rttMs: number | null
  writer: string | null
  choice: GatewayChoice
  onSwitch: () => void
}

/** Connection status, the gateway holding this socket and the writer holding the game. */
export function ConnectionBadge({ status, attempt, reconnects, gateway, rttMs, writer, choice, onSwitch }: Props) {
  const live = status === 'open'
  return (
    <div data-testid="connection" data-status={status} className="flex flex-wrap items-center gap-2 text-xs">
      <span className={`chip ${live ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-100 text-amber-800'}`}>
        <SignalIcon className="h-3.5 w-3.5" />
        {live ? 'Live' : status === 'reconnecting' ? `Reconnecting (attempt ${attempt})…` : 'Connecting…'}
      </span>
      {gateway && <span className="chip bg-ink-100 text-ink-600">gateway {gateway}</span>}
      {rttMs !== null && <span className="chip bg-ink-100 text-ink-600">RTT {rttMs} ms</span>}
      {writer && (
        <span className="chip bg-plum-100 text-plum-700">
          <ServerIcon className="h-3.5 w-3.5" /> writer {writer}
        </span>
      )}
      {reconnects > 0 && <span className="chip bg-ink-100 text-ink-600">reconnected {reconnects}×</span>}
      <button type="button" onClick={onSwitch} className="ml-auto text-plum-700 hover:underline">
        Use gateway {choice === 'a' ? 'B' : 'A'}
      </button>
    </div>
  )
}
