import { useCallback, useEffect, useRef, useState } from 'react'

/** Fetches now and every intervalMs; keeps the last good value on a failed poll. */
export function usePoll<T>(fetcher: () => Promise<T>, intervalMs: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fetchRef = useRef(fetcher)
  fetchRef.current = fetcher
  const refresh = useCallback(async () => {
    try {
      setData(await fetchRef.current())
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [])
  useEffect(() => {
    void refresh()
    if (intervalMs <= 0) return
    const t = setInterval(() => void refresh(), intervalMs)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, refresh, ...deps])
  return { data, error, refresh }
}
