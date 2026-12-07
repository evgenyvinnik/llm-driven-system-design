import type { ClockView, Color, GameResult } from '@/types'

/** 4:05, or 8.3 under ten seconds. */
export function formatClock(ms: number): string {
  const v = Math.max(0, ms)
  if (v < 10_000) return (Math.floor(v / 100) / 10).toFixed(1)
  const total = Math.floor(v / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

export function formatWait(ms: number): string {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const REASONS: Record<string, string> = {
  checkmate: 'checkmate',
  stalemate: 'stalemate',
  threefold_repetition: 'threefold repetition',
  fifty_move_rule: 'fifty-move rule',
  insufficient_material: 'insufficient material',
  resignation: 'resignation',
  agreement: 'agreement',
  timeout: 'time',
  timeout_vs_insufficient_material: 'time vs insufficient material',
  aborted: 'aborted',
}

export function reasonLabel(reason: string | null): string {
  return reason ? (REASONS[reason] ?? reason.replace(/_/g, ' ')) : ''
}

export function resultSentence(result: GameResult | null, reason: string | null, white: string, black: string): string {
  if (reason === 'aborted') return 'Game aborted: a first move was not made in time'
  if (result === '1/2-1/2') return reason === 'timeout_vs_insufficient_material' ? 'Draw: a flag fell, but the opponent cannot checkmate' : `Draw by ${reasonLabel(reason)}`
  if (result === '1-0') return `${white} wins by ${reasonLabel(reason)}`
  if (result === '0-1') return `${black} wins by ${reasonLabel(reason)}`
  return ''
}

export function timeAgo(iso: string | null): string {
  if (!iso) return ''
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return `${Math.round(s)}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86_400)}d ago`
}

/** Clock values for display: the running side counts down from when the update arrived. */
export function displayClock(clock: ClockView | null, receivedAt: number, now: number): Record<Color, number> {
  if (!clock) return { white: 0, black: 0 }
  const elapsed = Math.max(0, now - receivedAt)
  return {
    white: clock.running === 'white' ? clock.whiteMs - elapsed : clock.whiteMs,
    black: clock.running === 'black' ? clock.blackMs - elapsed : clock.blackMs,
  }
}

export function ratingDiffText(diff: number | null): string {
  if (diff === null) return ''
  return diff > 0 ? `+${diff}` : String(diff)
}
