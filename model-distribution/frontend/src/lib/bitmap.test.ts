import { describe, expect, it } from 'vitest'
import { availability, decodeBitmap } from './bitmap'

describe('bitmap decoding', () => {
  it('reads bits little-endian within each byte, matching the backend', () => {
    // byte 0 = 0b00100001 (chunks 0 and 5), byte 1 = 0b00000001 (chunk 8)
    const b64 = btoa(String.fromCharCode(0x21, 0x01))
    const bits = decodeBitmap(b64, 10)
    expect(bits.map((b, i) => (b ? i : -1)).filter((i) => i >= 0)).toEqual([0, 5, 8])
  })

  it('an empty bitmap means nothing yet', () => {
    expect(decodeBitmap('', 4)).toEqual([false, false, false, false])
  })

  it('counts holders per chunk', () => {
    expect(availability([[true, false, true], [true, true, false]], 3)).toEqual([2, 1, 1])
  })
})
