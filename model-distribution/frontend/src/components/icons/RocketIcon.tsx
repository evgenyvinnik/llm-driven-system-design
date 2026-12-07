import type { SVGProps } from 'react'

export function RocketIcon({ className = 'h-4 w-4', ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" {...props}>
      <path d="M5 15c-1.5 1.5-2 5-2 5s3.5-.5 5-2" /><path d="M9 15 6 12c1-4 4-8 10-9 1 0 2 1 2 2-1 6-5 9-9 10z" /><circle cx="14.5" cy="9.5" r="1.5" />
    </svg>
  )
}
