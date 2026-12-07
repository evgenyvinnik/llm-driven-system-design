import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'
import { ResultsTable } from '@/components/policies/ResultsTable'
import { SimForm } from '@/components/policies/SimForm'
import { Timeline } from '@/components/policies/Timeline'
import { ErrorNote, PageHeader } from '@/components/shared/Notes'
import { bytes } from '@/lib/format'
import { api } from '@/services/api'
import type { SimParams, SimResult } from '@/types'

export const Route = createFileRoute('/policies')({ component: PoliciesPage })

const DEFAULTS: SimParams = { capacityMb: 256, zipfS: 0.9, scanFiles: 12, scanFileMb: 64, requests: 60000, seed: 42 }

function PoliciesPage() {
  const [params, setParams] = useState(DEFAULTS)
  const [result, setResult] = useState<SimResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = useCallback(async (p: SimParams) => {
    setBusy(true)
    setError(null)
    try {
      setResult(await api.simulate(p))
    } catch (err) {
      setError((err as Error).message)
    }
    setBusy(false)
  }, [])
  useEffect(() => {
    void run(DEFAULTS)
  }, [run])
  const o = result?.options
  return (
    <div className="page">
      <PageHeader title="Eviction policy comparison" />
      <p className="max-w-4xl text-sm text-slate-600">
        One trace, four policies, the same byte budget. The trace is a Zipf workload over many small files and a few large ones, with a one-time scan of huge files in the middle. The simulator runs the same policy classes the cache nodes run.
      </p>
      <SimForm params={params} onChange={setParams} onRun={() => void run(params)} busy={busy} />
      {error && <ErrorNote>{error}</ErrorNote>}
      {result && o && (
        <>
          <p className="text-xs text-slate-500">
            {o.requests.toLocaleString()} requests over {o.smallFiles} small and {o.largeFiles} large files ({bytes(result.totalBytesRequested)} requested), scan of {o.scanFiles} × {bytes(o.scanFileBytes)} at {o.scanAt * 100}% of the trace, cache {bytes(o.capacityBytes)}. Ran in {result.durationMs} ms.
          </p>
          <ResultsTable results={result.results} />
          <div className="grid gap-4 lg:grid-cols-2">
            <Timeline results={result.results} scanAt={o.scanAt} metric="requestHitRatio" />
            <Timeline results={result.results} scanAt={o.scanAt} metric="byteHitRatio" />
          </div>
        </>
      )}
    </div>
  )
}
