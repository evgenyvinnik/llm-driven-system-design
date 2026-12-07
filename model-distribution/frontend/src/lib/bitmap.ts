/** Decodes the base64 chunk bitmap the tracker publishes (bit i of byte i>>3). */
export function decodeBitmap(b64: string, size: number): boolean[] {
  const out = new Array<boolean>(size).fill(false)
  if (!b64) return out
  const raw = atob(b64)
  for (let i = 0; i < size; i++) {
    const byte = raw.charCodeAt(i >> 3)
    out[i] = (byte & (1 << (i & 7))) !== 0
  }
  return out
}

/** How many hosts hold each chunk: the rarity the rarest-first strategy sorts by. */
export function availability(bitmaps: boolean[][], size: number): number[] {
  const counts = new Array<number>(size).fill(0)
  for (const b of bitmaps) for (let i = 0; i < size; i++) if (b[i]) counts[i]++
  return counts
}
