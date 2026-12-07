import { rate } from '@/lib/format'
import type { LiveView } from '@/types'

function usageColor(u: number) {
  return u > 0.9 ? '#e11d48' : u > 0.6 ? '#d97706' : '#0d9488'
}

/** Origin, core and racks, with each link's usage against its cap. */
export function TopologyView({ live }: { live: LiveView }) {
  const racks = live.links.racks
  const W = 980
  const rackW = (W - 40) / Math.max(1, racks.length)
  const o = live.links.origin
  const ou = o.capBps > 0 ? o.bps / o.capBps : 0
  return (
    <svg viewBox={`0 0 ${W} 300`} className="w-full" role="img" aria-label="Rack topology">
      <rect x={W / 2 - 80} y={6} width={160} height={36} rx={6} fill="#0f172a" />
      <text x={W / 2} y={22} textAnchor="middle" fontSize={12} fill="#fff" fontWeight={600}>origin</text>
      <text x={W / 2} y={36} textAnchor="middle" fontSize={10} fill="#99f6e4">{rate(o.bps)} of {rate(o.capBps)}</text>
      <line x1={W / 2} y1={42} x2={W / 2} y2={78} stroke={usageColor(ou)} strokeWidth={2 + 8 * ou} />
      <rect x={20} y={78} width={W - 40} height={18} rx={4} fill="#e2e8f0" />
      <text x={W / 2} y={91} textAnchor="middle" fontSize={10} fill="#475569">core (simulated rack uplinks)</text>
      {racks.map((r, i) => {
        const cx = 20 + rackW * i + rackW / 2
        const down = r.capBps > 0 ? r.downBps / r.capBps : 0
        const up = r.capBps > 0 ? r.upBps / r.capBps : 0
        const hosts = live.hosts.filter((h) => h.rack === r.rack)
        return (
          <g key={r.rack}>
            <line x1={cx - 10} y1={96} x2={cx - 10} y2={150} stroke={usageColor(down)} strokeWidth={2 + 8 * down} />
            <line x1={cx + 10} y1={96} x2={cx + 10} y2={150} stroke={usageColor(up)} strokeWidth={2 + 8 * up} />
            <text x={cx - 16} y={126} textAnchor="end" fontSize={10} fill="#334155">↓ {rate(r.downBps)}</text>
            <text x={cx + 16} y={126} fontSize={10} fill="#334155">↑ {rate(r.upBps)}</text>
            <rect x={cx - rackW / 2 + 10} y={150} width={rackW - 20} height={140} rx={8} fill="#f8fafc" stroke="#cbd5e1" />
            <text x={cx} y={168} textAnchor="middle" fontSize={11} fontWeight={600} fill="#0f172a">rack {r.rack} · link cap {rate(r.capBps)}</text>
            {hosts.map((h, j) => {
              const cols = Math.min(3, hosts.length)
              const bw = (rackW - 50) / cols
              const x = cx - rackW / 2 + 20 + (j % cols) * bw
              const y = 180 + Math.floor(j / cols) * 34
              const p = live.chunkCount ? h.haveCount / live.chunkCount : 0
              return (
                <g key={h.id}>
                  <rect x={x} y={y} width={bw - 8} height={26} rx={4} fill={h.live ? '#fff' : '#ffe4e6'} stroke={h.live ? '#94a3b8' : '#fb7185'} />
                  <rect x={x} y={y + 22} width={(bw - 8) * p} height={4} rx={2} fill="#0d9488" />
                  <text x={x + 6} y={y + 16} fontSize={10} fontFamily="monospace" fill="#0f172a">{h.id} {Math.round(p * 100)}%</text>
                </g>
              )
            })}
          </g>
        )
      })}
    </svg>
  )
}
