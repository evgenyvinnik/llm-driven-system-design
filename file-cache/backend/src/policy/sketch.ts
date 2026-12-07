/**
 * Count-Min sketch with 4-bit saturating counters and periodic halving
 * (TinyLFU's "reset"). It estimates how often a key was requested recently
 * in a few bytes per entry, without remembering the keys themselves, so it can
 * count requests for files the cache doesn't hold, which is what an admission
 * filter needs.
 * @module policy/sketch
 */
const MAX = 15

function hash32(str: string, seed: number): number {
  let h = 0x811c9dc5 ^ seed
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

const SEEDS = [0x9747b28c, 0x2f1d3a5b, 0x5bd1e995, 0x1b873593]

export class FrequencySketch {
  private readonly table: Uint8Array
  private readonly mask: number
  private samples = 0
  readonly resetAfter: number
  resets = 0

  /** `expectedItems` sizes the table (width rounded up to a power of two). */
  constructor(expectedItems = 4096, resetMultiplier = 10) {
    let width = 64
    while (width < expectedItems * 2) width *= 2
    this.mask = width - 1
    this.table = new Uint8Array(width * SEEDS.length)
    this.resetAfter = expectedItems * resetMultiplier
  }

  private index(row: number, key: string): number {
    return row * (this.mask + 1) + (hash32(key, SEEDS[row]) & this.mask)
  }

  estimate(key: string): number {
    let min = MAX
    for (let r = 0; r < SEEDS.length; r++) min = Math.min(min, this.table[this.index(r, key)])
    return min
  }

  /** Conservative update: only the counters at the current minimum grow. */
  increment(key: string): void {
    const idx = SEEDS.map((_, r) => this.index(r, key))
    let min = MAX
    for (const i of idx) min = Math.min(min, this.table[i])
    if (min < MAX) for (const i of idx) if (this.table[i] === min) this.table[i] = min + 1
    if (++this.samples >= this.resetAfter) this.halve()
  }

  /** Age every counter so yesterday's popularity fades. */
  halve(): void {
    for (let i = 0; i < this.table.length; i++) this.table[i] >>= 1
    this.samples = Math.floor(this.samples / 2)
    this.resets++
  }
}
