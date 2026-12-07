/** Keyboard alternative: type a move in SAN (Nf3, O-O) or UCI (g1f3). */
import { useState, type FormEvent } from 'react'
import { parseTypedMove } from '@/lib/board'

interface Props {
  fen: string
  disabled: boolean
  onMove: (uci: string) => void
}

export function MoveInput({ fen, disabled, onMove }: Props) {
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const uci = parseTypedMove(fen, text)
    if (!uci) return setError(`"${text}" isn't a legal move here`)
    setError(null)
    setText('')
    onMove(uci)
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-1" aria-label="Type a move">
      <div className="flex gap-2">
        <input
          name="move"
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={disabled}
          placeholder={disabled ? 'Waiting…' : 'Type a move: e4, Nf3, O-O'}
          className="min-w-0 flex-1 rounded-md border border-ink-200 bg-white px-3 py-1.5 font-mono text-sm disabled:bg-ink-50"
          autoComplete="off"
        />
        <button type="submit" disabled={disabled || !text.trim()} className="btn-secondary">
          Play
        </button>
      </div>
      {error && <p className="text-xs text-rose-600">{error}</p>}
    </form>
  )
}
