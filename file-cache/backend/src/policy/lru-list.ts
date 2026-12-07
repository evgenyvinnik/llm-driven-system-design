/**
 * A doubly-linked recency list with byte totals. Head is least recently used.
 * O(1) touch, push at either end and removal.
 * @module policy/lru-list
 */
interface Node {
  key: string
  size: number
  prev: Node | null
  next: Node | null
}

export class LruList {
  private head: Node | null = null
  private tail: Node | null = null
  private nodes = new Map<string, Node>()
  bytes = 0

  get count(): number {
    return this.nodes.size
  }

  has(key: string): boolean {
    return this.nodes.has(key)
  }

  sizeOf(key: string): number | undefined {
    return this.nodes.get(key)?.size
  }

  /** Insert (or move) at the most-recently-used end. */
  pushMru(key: string, size: number): void {
    this.remove(key)
    const node: Node = { key, size, prev: this.tail, next: null }
    if (this.tail) this.tail.next = node
    else this.head = node
    this.tail = node
    this.nodes.set(key, node)
    this.bytes += size
  }

  /** Insert (or move) at the least-recently-used end: next in line to go. */
  pushLru(key: string, size: number): void {
    this.remove(key)
    const node: Node = { key, size, prev: null, next: this.head }
    if (this.head) this.head.prev = node
    else this.tail = node
    this.head = node
    this.nodes.set(key, node)
    this.bytes += size
  }

  touch(key: string): void {
    const node = this.nodes.get(key)
    if (node) this.pushMru(key, node.size)
  }

  remove(key: string): boolean {
    const node = this.nodes.get(key)
    if (!node) return false
    if (node.prev) node.prev.next = node.next
    else this.head = node.next
    if (node.next) node.next.prev = node.prev
    else this.tail = node.prev
    this.nodes.delete(key)
    this.bytes -= node.size
    return true
  }

  /** Least recently used first. */
  *fromLru(): Generator<{ key: string; size: number }> {
    for (let n = this.head; n; n = n.next) yield { key: n.key, size: n.size }
  }

  peekLru(): { key: string; size: number } | null {
    return this.head ? { key: this.head.key, size: this.head.size } : null
  }
}
