import { useState } from 'react'
import { BoltIcon } from '@/components/icons'
import { Chip } from '@/components/shared/Chips'
import type { ChaosSwitch } from '@/types'

const UNTIL_DISARMED = 1_000_000

function SwitchRow({ s, onArm }: { s: ChaosSwitch; onArm: (name: string, count: number, filter: string) => void }) {
  const [count, setCount] = useState(1)
  const [filter, setFilter] = useState('')
  const armed = s.remaining > 0
  return (
    <tr className={armed ? 'bg-amber-50/50' : undefined}>
      <td className="td">
        <div className="font-mono text-sm font-medium">{s.name}</div>
        <div className="text-xs text-slate-500">{s.description}</div>
      </td>
      <td className="td">
        {armed ? (
          <Chip tone="amber">
            armed ×{s.remaining >= UNTIL_DISARMED / 10 ? '∞' : s.remaining}
            {s.pathFilter ? ` on “${s.pathFilter}”` : ''}
          </Chip>
        ) : (
          <Chip>off</Chip>
        )}
      </td>
      <td className="td tabular-nums">{s.fired}</td>
      <td className="td">
        <div className="flex items-center gap-2">
          <select className="input" value={count} onChange={(e) => setCount(Number(e.target.value))} aria-label={`${s.name} count`}>
            <option value={1}>next 1</option>
            <option value={3}>next 3</option>
            <option value={10}>next 10</option>
            <option value={UNTIL_DISARMED}>until disarmed</option>
          </select>
          <input className="input w-44 font-mono" placeholder="path filter (optional)" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={`${s.name} path filter`} />
          <button type="button" className="btn-primary" onClick={() => onArm(s.name, count, filter)}>
            <BoltIcon className="h-3.5 w-3.5" /> Arm
          </button>
          {armed && (
            <button type="button" className="btn-ghost" onClick={() => onArm(s.name, 0, '')}>
              Disarm
            </button>
          )}
        </div>
      </td>
    </tr>
  )
}

export function SwitchesPanel({ switches, onArm }: { switches: ChaosSwitch[]; onArm: (name: string, count: number, filter: string) => void }) {
  return (
    <section className="card overflow-x-auto" aria-label="Chaos switches">
      <div className="border-b border-slate-100 px-4 py-2.5 card-title">Fault switches (armed per request, then they disarm themselves)</div>
      <table className="w-full">
        <thead className="bg-slate-50">
          <tr>
            {['Switch', 'State', 'Fired', 'Arm'].map((h) => (
              <th key={h} className="th">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {switches.map((s) => (
            <SwitchRow key={s.name} s={s} onArm={onArm} />
          ))}
        </tbody>
      </table>
    </section>
  )
}
