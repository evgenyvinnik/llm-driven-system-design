/**
 * Which gateway this browser's socket uses. Both gateways serve every game; the
 * default splits users between them so two people usually play through different
 * gateways. The choice can be switched from the connection badge.
 */
export type GatewayChoice = 'a' | 'b'
const KEY = 'rookery.gateway'

export function gatewayFor(username: string): GatewayChoice {
  const saved = localStorage.getItem(`${KEY}.${username}`)
  if (saved === 'a' || saved === 'b') return saved
  const sum = [...username].reduce((s, ch) => s + ch.charCodeAt(0), 0)
  return sum % 2 === 0 ? 'a' : 'b'
}

export function setGateway(username: string, choice: GatewayChoice): void {
  localStorage.setItem(`${KEY}.${username}`, choice)
}

export function gatewayPath(choice: GatewayChoice): string {
  return choice === 'a' ? '/ws' : '/ws-b'
}
