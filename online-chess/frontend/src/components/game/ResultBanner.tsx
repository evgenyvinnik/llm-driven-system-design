import { resultSentence } from '@/lib/format'
import type { Game } from '@/types'

export function ResultBanner({ game }: { game: Game }) {
  if (game.status === 'active') return null
  return (
    <div data-testid="result" className="rounded-lg bg-ink-800 px-4 py-3 text-center text-brass-100">
      <div className="text-2xl font-semibold">{game.result ?? '–'}</div>
      <div className="text-sm">{resultSentence(game.result, game.endReason, game.white.displayName, game.black.displayName)}</div>
    </div>
  )
}
