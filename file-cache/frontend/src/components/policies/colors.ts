export const POLICY_LABEL: Record<string, string> = {
  lru: 'LRU',
  slru: 'Segmented LRU',
  tinylfu: 'TinyLFU + SLRU (chosen)',
  'tinylfu-av': 'TinyLFU + SLRU, aggregate rule',
}

export const POLICY_COLOR: Record<string, string> = { lru: '#94a3b8', slru: '#6366f1', tinylfu: '#0891b2', 'tinylfu-av': '#d97706' }
