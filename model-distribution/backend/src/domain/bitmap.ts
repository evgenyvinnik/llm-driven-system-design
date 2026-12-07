/**
 * A chunk bitmap: bit i is set once chunk i is on disk AND hash-verified. Hosts
 * persist it after every verified chunk (the commit point for resume) and send
 * it whole in heartbeats, which is how a restarted tracker rebuilds its view.
 * @module domain/bitmap
 */
export class Bitmap {
  readonly bytes: Uint8Array

  constructor(
    readonly size: number,
    bytes?: Uint8Array,
  ) {
    const len = Math.ceil(size / 8)
    this.bytes = new Uint8Array(len)
    if (bytes) this.bytes.set(bytes.subarray(0, len))
    // Bits past `size` are never set, even if the input had them.
    if (size % 8 !== 0 && len > 0) this.bytes[len - 1] &= (1 << size % 8) - 1
  }

  static fromBase64(b64: string, size: number): Bitmap {
    return new Bitmap(size, new Uint8Array(Buffer.from(b64, 'base64')))
  }

  static full(size: number): Bitmap {
    const b = new Bitmap(size)
    for (let i = 0; i < size; i++) b.set(i)
    return b
  }

  has(i: number): boolean {
    return i >= 0 && i < this.size && (this.bytes[i >> 3] & (1 << (i & 7))) !== 0
  }

  set(i: number): void {
    if (i >= 0 && i < this.size) this.bytes[i >> 3] |= 1 << (i & 7)
  }

  clear(i: number): void {
    if (i >= 0 && i < this.size) this.bytes[i >> 3] &= ~(1 << (i & 7))
  }

  count(): number {
    let n = 0
    for (const byte of this.bytes) {
      let v = byte
      while (v) {
        v &= v - 1
        n++
      }
    }
    return n
  }

  isComplete(): boolean {
    return this.count() === this.size
  }

  missing(): number[] {
    const out: number[] = []
    for (let i = 0; i < this.size; i++) if (!this.has(i)) out.push(i)
    return out
  }

  indices(): number[] {
    const out: number[] = []
    for (let i = 0; i < this.size; i++) if (this.has(i)) out.push(i)
    return out
  }

  toBase64(): string {
    return Buffer.from(this.bytes).toString('base64')
  }

  clone(): Bitmap {
    return new Bitmap(this.size, this.bytes)
  }
}
