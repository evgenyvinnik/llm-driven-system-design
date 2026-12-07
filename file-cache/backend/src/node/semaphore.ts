/**
 * Counting semaphore: caps concurrent origin downloads per node. When a node
 * dies and its keys move, the new owner's misses queue here instead of all
 * hitting the origin at once.
 * @module node/semaphore
 */
export class Semaphore {
  private waiters: (() => void)[] = []
  active = 0

  constructor(readonly limit: number) {}

  get queued(): number {
    return this.waiters.length
  }

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.waiters.push(r))
    else this.active++
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiters.shift()
      if (next) next()
      else this.active--
    }
  }
}
