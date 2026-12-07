import { useEffect, useState } from 'react'

/** performance.now(), refreshed every intervalMs while `active`. Drives clock interpolation. */
export function useNow(intervalMs = 100, active = true): number {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(performance.now()), intervalMs)
    return () => clearInterval(t)
  }, [intervalMs, active])
  return now
}
