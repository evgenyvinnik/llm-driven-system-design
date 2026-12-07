import { describe, expect, it } from 'vitest'
import { clientMessage } from './ws-server.js'

describe('socket messages', () => {
  it('drops a forged user id: identity comes from the session at upgrade, never from a message', () => {
    const parsed = clientMessage.parse({ type: 'move', gameId: 'g', moveId: 'm', ply: 0, uci: 'e2e4', userId: 'u_bob' })
    expect(parsed).not.toHaveProperty('userId')
    expect(clientMessage.parse({ type: 'resign', gameId: 'g', userId: 'u_bob' })).toEqual({ type: 'resign', gameId: 'g' })
  })

  it('rejects malformed commands', () => {
    expect(() => clientMessage.parse({ type: 'move', gameId: 'g', moveId: 'm', ply: -1, uci: 'e2e4' })).toThrow()
    expect(() => clientMessage.parse({ type: 'teleport', gameId: 'g' })).toThrow()
    expect(() => clientMessage.parse({ type: 'join', gameId: 'g', role: 'admin' })).toThrow()
  })
})
