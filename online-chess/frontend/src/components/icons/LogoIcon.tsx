import type { IconProps } from './types'

export function LogoIcon({ className = 'h-4 w-4', title }: IconProps) {
  return (
    <svg viewBox="0 0 32 32" className={className} fill="currentColor" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>
      {title && <title>{title}</title>}
      <path d="M9 25h14v-3H9zM11 21h10l-1-8h-8zM10 12h12V7h-2.5v2h-2V7h-3v2h-2V7H10z" />
    </svg>
  )
}
