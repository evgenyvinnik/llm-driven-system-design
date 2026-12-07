import type { SVGProps } from 'react'

export function BoltIcon({ className = 'h-4 w-4', ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" {...props}>
      <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
    </svg>
  )
}
