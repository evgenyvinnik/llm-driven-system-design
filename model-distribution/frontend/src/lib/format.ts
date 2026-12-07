export const MiB = 1024 * 1024

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—'
  if (n >= 1024 * MiB) return `${(n / (1024 * MiB)).toFixed(2)} GiB`
  if (n >= MiB) return `${(n / MiB).toFixed(n >= 100 * MiB ? 0 : 1)} MiB`
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KiB`
  return `${n} B`
}

export function rate(bps: number | null | undefined): string {
  if (!bps) return '0'
  return `${(bps / MiB).toFixed(bps >= 10 * MiB ? 0 : 1)} MiB/s`
}

export function seconds(s: number | null | undefined): string {
  if (s === null || s === undefined) return '—'
  if (s < 120) return `${s.toFixed(1)} s`
  if (s < 7200) return `${(s / 60).toFixed(1)} min`
  if (s < 172_800) return `${(s / 3600).toFixed(1)} h`
  return `${(s / 86_400).toFixed(2)} days`
}

export function ago(iso: string | number | null | undefined): string {
  if (!iso) return '—'
  const t = typeof iso === 'number' ? iso : Date.parse(iso)
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return `${Math.round(s)}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`
  return new Date(t).toLocaleDateString()
}

export function clock(iso: string | number): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export const pct = (x: number) => `${Math.round(x * 100)}%`
