import { useEffect, useState } from 'react'
import { bytes } from '@/lib/format'

const MB = 1024 * 1024

export function OriginSettings({ latencyMs, bandwidthBps, onSave }: { latencyMs: number; bandwidthBps: number; onSave: (latencyMs: number, bandwidthBps: number) => void }) {
  const [lat, setLat] = useState(latencyMs)
  const [bw, setBw] = useState(bandwidthBps / MB)
  useEffect(() => {
    setLat(latencyMs)
    setBw(bandwidthBps / MB)
  }, [latencyMs, bandwidthBps])
  return (
    <form
      className="card flex flex-wrap items-end gap-4 p-4"
      aria-label="Origin speed"
      onSubmit={(e) => {
        e.preventDefault()
        onSave(lat, Math.round(bw * MB))
      }}
    >
      <div className="card-title w-full">Origin speed</div>
      <label className="text-xs font-medium text-slate-600">
        Time to first byte (ms)
        <input className="input mt-1 block w-32" type="number" min={0} value={lat} onChange={(e) => setLat(Number(e.target.value))} />
      </label>
      <label className="text-xs font-medium text-slate-600">
        Bandwidth per stream (MiB/s, 0 = no cap)
        <input className="input mt-1 block w-32" type="number" min={0} step={0.25} value={bw} onChange={(e) => setBw(Number(e.target.value))} />
      </label>
      <button type="submit" className="btn-primary">Apply</button>
      <span className="text-xs text-slate-500">now: {latencyMs} ms, {bandwidthBps ? `${bytes(bandwidthBps)}/s` : 'uncapped'}</span>
    </form>
  )
}
