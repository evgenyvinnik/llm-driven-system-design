import type { IconProps } from './types'

export function GaugeIcon({ className = 'h-4 w-4', title }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>
      {title && <title>{title}</title>}
      <path d="M12 14l3.5-3.5" /><path d="M4.9 19a9 9 0 1 1 14.2 0" /><circle cx="12" cy="14" r="1.2" />
    </svg>
  )
}
