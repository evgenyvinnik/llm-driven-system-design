import { create } from 'zustand'
import type { ReadOutcome } from '@/types'

/** Results of reads made from this browser tab (the "Try a read" panel). */
interface ReadsState {
  outcomes: ReadOutcome[]
  add: (o: ReadOutcome) => void
}

export const useReadsStore = create<ReadsState>((set) => ({
  outcomes: [],
  add: (o) => set((s) => ({ outcomes: [o, ...s.outcomes].slice(0, 8) })),
}))
