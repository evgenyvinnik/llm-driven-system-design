import { FlagIcon, HandshakeIcon, XIcon } from '@/components/icons'
import type { Color, Game } from '@/types'

interface Props {
  game: Game
  myColor: Color
  onAct: (type: 'resign' | 'offer_draw' | 'accept_draw' | 'decline_draw' | 'abort') => void
}

export function GameActions({ game, myColor, onAct }: Props) {
  if (game.status !== 'active') return null
  const offeredToMe = game.drawOffer !== null && game.drawOffer !== myColor
  const iOffered = game.drawOffer === myColor
  return (
    <div className="space-y-2">
      {offeredToMe && (
        <div data-testid="draw-offer" className="flex items-center justify-between gap-2 rounded-md bg-brass-100 px-3 py-2 text-sm">
          <span>Your opponent offers a draw</span>
          <span className="flex gap-2">
            <button type="button" className="btn-primary" onClick={() => onAct('accept_draw')}>
              Accept
            </button>
            <button type="button" className="btn-secondary" onClick={() => onAct('decline_draw')}>
              Decline
            </button>
          </span>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {game.ply < 2 ? (
          <button type="button" className="btn-secondary" onClick={() => onAct('abort')}>
            <XIcon /> Abort
          </button>
        ) : (
          <button type="button" className="btn-secondary" disabled={iOffered || offeredToMe} onClick={() => onAct('offer_draw')}>
            <HandshakeIcon /> {iOffered ? 'Draw offered' : 'Offer draw'}
          </button>
        )}
        <button type="button" className="btn-danger" onClick={() => window.confirm('Resign this game?') && onAct('resign')}>
          <FlagIcon /> Resign
        </button>
      </div>
    </div>
  )
}
