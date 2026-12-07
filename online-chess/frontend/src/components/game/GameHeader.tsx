import { EyeIcon } from '@/components/icons'
import type { Game } from '@/types'

export function GameHeader({ game, spectators }: { game: Game; spectators: number }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-ink-600">
      <span className="font-semibold text-ink-900">
        {game.white.displayName} vs {game.black.displayName}
      </span>
      <span className="chip bg-ink-100">
        {game.timeControl} · {game.category}
      </span>
      <span className="chip bg-ink-100">{game.rated ? 'rated' : 'casual'}</span>
      <span className="chip bg-ink-100" data-testid="spectator-count">
        <EyeIcon className="h-3.5 w-3.5" /> {spectators} watching
      </span>
    </div>
  )
}
