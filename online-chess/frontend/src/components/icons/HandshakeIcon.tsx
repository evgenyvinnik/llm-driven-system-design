import type { IconProps } from './types'

export function HandshakeIcon({ className = 'h-4 w-4', title }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>
      {title && <title>{title}</title>}
      <path d="M3 12l4-4 5 3 5-3 4 4-6 6-3-2-3 2z" /><path d="M9 14l2 2" />
    </svg>
  )
}
