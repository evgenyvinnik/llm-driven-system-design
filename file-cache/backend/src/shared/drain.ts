/**
 * Waits for a writable to drain or close, removing both listeners after, so
 * a long stream under backpressure doesn't pile up listeners.
 * @module shared/drain
 */
import type { Writable } from 'node:stream'

export function waitDrain(w: Writable): Promise<void> {
  if (w.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      w.off('drain', done)
      w.off('close', done)
      resolve()
    }
    w.on('drain', done)
    w.on('close', done)
  })
}
