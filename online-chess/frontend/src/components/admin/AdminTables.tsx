import { timeAgo } from '@/lib/format'
import type { AdminOverview } from '@/types'

export function InstancesTable({ data, onCrash }: { data: AdminOverview; onCrash: (id: string) => void }) {
  const max = Math.max(1, ...data.instances.map((i) => i.gamesOwned))
  return (
    <table className="table" aria-label="Game-service instances">
      <thead>
        <tr>
          <th>Instance</th>
          <th>Status</th>
          <th>Games written</th>
          <th>Last renewal</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {data.instances.map((i) => (
          <tr key={i.id}>
            <td className="font-mono">{i.id}</td>
            <td>{i.live ? <span className="chip bg-emerald-50 text-emerald-700">live</span> : <span className="chip bg-rose-50 text-rose-700">dead</span>}</td>
            <td>
              <div className="flex items-center gap-2">
                <div className="h-2.5 rounded bg-plum-500" style={{ width: `${(i.gamesOwned / max) * 120}px` }} />
                {i.gamesOwned}
              </div>
            </td>
            <td className="text-ink-400">{i.lastRenewalMs ? timeAgo(new Date(i.lastRenewalMs).toISOString()) : '–'}</td>
            <td>
              {i.live && (
                <button type="button" className="btn-danger" onClick={() => onCrash(i.id)}>
                  Crash
                </button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function FailoverTable({ data }: { data: AdminOverview }) {
  return (
    <table className="table" aria-label="Failovers">
      <thead>
        <tr>
          <th>Game</th>
          <th>From</th>
          <th>To</th>
          <th>Token</th>
          <th>At ply</th>
          <th>Outage credited</th>
          <th>When</th>
        </tr>
      </thead>
      <tbody>
        {data.failovers.length === 0 && (
          <tr>
            <td colSpan={7} className="py-4 text-center text-ink-400">
              No takeovers yet. Crash an instance mid-game to see one.
            </td>
          </tr>
        )}
        {data.failovers.map((f) => (
          <tr key={f.id}>
            <td className="font-mono">{f.gameId}</td>
            <td className="font-mono text-ink-600">{f.from ?? '–'}</td>
            <td className="font-mono">
              {f.to}
              {f.from === f.to && <span className="block font-sans text-xs text-ink-400">same instance re-claimed after its lease lapsed</span>}
            </td>
            <td>{f.token}</td>
            <td>{f.ply}</td>
            <td>{f.outageCreditMs} ms</td>
            <td className="text-ink-400">{timeAgo(f.at)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function QueuesTable({ data }: { data: AdminOverview }) {
  return (
    <table className="table" aria-label="Matchmaking queues">
      <thead>
        <tr>
          <th>Pool</th>
          <th>Waiting</th>
          <th>Longest wait</th>
        </tr>
      </thead>
      <tbody>
        {data.queues.map((q) => (
          <tr key={q.timeControl}>
            <td>
              <span className="font-mono">{q.timeControl}</span> <span className="text-ink-400">{q.label}</span>
            </td>
            <td>{q.waiting}</td>
            <td>{q.waiting > 0 ? `${Math.round(q.oldestWaitMs / 1000)} s` : '–'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function ActiveGamesTable({ data }: { data: AdminOverview }) {
  return (
    <table className="table" aria-label="Active games">
      <thead>
        <tr>
          <th>Game</th>
          <th>Players</th>
          <th>Ply</th>
          <th>Lease holder</th>
          <th>Fencing token</th>
        </tr>
      </thead>
      <tbody>
        {data.games.map((g) => (
          <tr key={g.id}>
            <td className="font-mono">{g.id}</td>
            <td>
              {g.white} vs {g.black} <span className="text-ink-400">{g.timeControl}</span>
            </td>
            <td>{g.ply}</td>
            <td className="font-mono">{g.leaseHolder ?? <span className="text-amber-700">none (orphaned)</span>}</td>
            <td>{g.token}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
