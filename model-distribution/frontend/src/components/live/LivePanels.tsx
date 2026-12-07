import { Chip } from '@/components/shared/Chips'
import { Panel } from '@/components/shared/Panel'
import { StatTile } from '@/components/shared/StatTile'
import { bytes, seconds } from '@/lib/format'
import type { LiveResponse } from '@/types'
import { BoundsBar } from './BoundsBar'
import { ChunkGrid } from './ChunkGrid'
import { HostProgressTable } from './HostProgressTable'
import { TopologyView } from './TopologyView'

export function LivePanels({ data }: { data: LiveResponse }) {
  const { distribution: d, live } = data
  if (!live) return <p className="text-sm text-slate-500">Waiting for the tracker&apos;s first view of this distribution…</p>
  const liveHosts = live.hosts.filter((h) => h.live)
  const have = liveHosts.reduce((s, h) => s + h.haveCount, 0)
  const progress = liveHosts.length ? have / (liveHosts.length * live.chunkCount) : 0
  const end = d.completedAt ? Date.parse(d.completedAt) : Date.now()
  const elapsed = (end - Date.parse(d.startedAt)) / 1000
  const originCopies = live.fileSize ? live.totals.bytesFromOrigin / live.fileSize : 0
  return (
    <div className="space-y-4" data-testid="live-panels">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Chip value={d.status} />
        <span className="font-mono">{d.version}</span>
        <span className="text-slate-500">
          {d.strategy} · {d.seeding} seeding{d.seeds.length > 0 ? ` (${d.seeds.join(', ')})` : ''} · {live.chunkCount} chunks of {bytes(live.chunkSize)}
        </span>
        {data.stale && <span className="chip bg-amber-100 text-amber-800">tracker view is stale (restarting?)</span>}
        {d.forgedManifest && <span className="chip bg-rose-100 text-rose-800">forged manifest test</span>}
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <StatTile label="Progress" value={`${Math.round(progress * 100)}%`} hint={`${live.totals.complete}/${live.hosts.length} hosts complete`} tone="teal" />
        <StatTile label={d.summary ? 'All hosts done in' : 'Elapsed'} value={seconds(d.summary?.timeToAllCompleteS ?? elapsed)} hint={d.summary ? `bound ${seconds(d.summary.boundForStrategyS)}` : undefined} />
        <StatTile label="Origin egress" value={`${originCopies.toFixed(2)} copies`} hint={bytes(live.totals.bytesFromOrigin)} />
        <StatTile label="Same rack / cross rack" value={`${bytes(live.totals.bytesSameRack)}`} hint={`${bytes(live.totals.bytesCrossRack)} across racks`} />
        <StatTile label="Corrupt caught" value={live.totals.corruptRejected} tone={live.totals.corruptRejected > 0 ? 'rose' : 'slate'} hint={live.scores.filter((s) => s.banned).map((s) => `${s.source} banned`).join(', ') || 'no bans'} />
        <StatTile label="Live hosts" value={`${live.totals.live}/${live.hosts.length}`} tone={live.totals.live < live.hosts.length ? 'amber' : 'slate'} hint={live.totals.rejected > 0 ? `${live.totals.rejected} rejected the manifest` : undefined} />
      </div>
      <Panel title="Chunk spread">
        <ChunkGrid live={live} />
      </Panel>
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Rack topology and link usage" className="xl:col-span-2">
          <TopologyView live={live} />
        </Panel>
        <Panel title="Bounds versus measured">
          <BoundsBar d={d} elapsedS={elapsed} />
        </Panel>
      </div>
      <Panel title="Per-host progress and throughput">
        <HostProgressTable live={live} />
      </Panel>
    </div>
  )
}
