import type { SVGProps } from 'react'

export function AlertIcon({ className = 'h-4 w-4', ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" {...props}>
      <path d="M12 3 2 21h20z" /><path d="M12 10v5M12 18h.01" />
    </svg>
  )
}
