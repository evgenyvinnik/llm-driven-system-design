import { useMemo } from 'react'
import { availability, decodeBitmap } from '@/lib/bitmap'
import type { LiveView } from '@/types'

const LABEL = 64

/** Hosts × chunks: each cell fills in as that host verifies that chunk. The top row shows how many hosts hold each chunk. */
export function ChunkGrid({ live }: { live: LiveView }) {
  const n = live.chunkCount
  const cell = Math.max(3, Math.min(10, Math.floor(1000 / n)))
  const rowH = 14
  const rows = useMemo(() => live.hosts.map((h) => ({ host: h, bits: decodeBitmap(h.have, n) })), [live.hosts, n])
  const avail = useMemo(() => availability(rows.filter((r) => r.host.live).map((r) => r.bits), n), [rows, n])
  const maxAvail = Math.max(1, rows.length)
  const width = LABEL + n * cell + 8
  const height = 24 + rows.length * rowH
  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label="Chunk grid" className="font-mono">
        <text x={0} y={11} fontSize={9} fill="#64748b">holders</text>
        {avail.map((a, i) => (
          <rect key={i} x={LABEL + i * cell} y={2} width={Math.max(1, cell - 1)} height={12} fill="#0d9488" opacity={0.12 + (0.88 * a) / maxAvail} />
        ))}
        {rows.map(({ host, bits }, r) => {
          const y = 22 + r * rowH
          const tone = !host.live ? '#fda4af' : host.state === 'rejected' ? '#fb7185' : host.banned ? '#f59e0b' : '#0d9488'
          return (
            <g key={host.id}>
              <text x={0} y={y + 10} fontSize={10} fill={host.live ? '#334155' : '#be123c'}>
                {host.id} {host.rack}
              </text>
              {!host.live && <rect x={LABEL} y={y} width={n * cell} height={rowH - 3} className="striped" fill="url(#lost)" opacity={0.6} />}
              {bits.map((b, i) => (
                <rect key={i} x={LABEL + i * cell} y={y} width={Math.max(1, cell - 1)} height={rowH - 3} fill={b ? tone : '#e2e8f0'} />
              ))}
            </g>
          )
        })}
        <defs>
          <pattern id="lost" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="3" height="6" fill="#fecdd3" />
          </pattern>
        </defs>
      </svg>
      <p className="mt-1 text-xs text-slate-500">
        Teal: verified chunk. Amber row: banned peer. Rose: lost host or rejected manifest. Top row: darker means more hosts hold that chunk (rarest-first copies the pale ones first).
      </p>
    </div>
  )
}
