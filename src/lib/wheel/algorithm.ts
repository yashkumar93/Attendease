export const W0 = 1.0
export const P = 0.20
export const R = 0.25
export const W_MIN = 0.02
export const CROSS_SESSION_MEMORY = 5

export type FairnessMode = 'smart' | 'random' | 'roundrobin'

export interface WheelStudent {
  id: number
  name: string
  roll_number: string
}

export interface SessionSpinInput {
  winnerStudentId: number
  candidateIds: number[]
  weightsSnapshot: Record<number, number>
  outcomeTag: string | null
  createdAt: string
}

export interface WeightDeltaInput {
  studentId: number
  weight: number
  pickDelta: number
  lastPickedAt: string | null
}

export interface SaveWheelSessionPayload {
  periodId: number
  fairnessMode: FairnessMode
  startedAt: string
  spins: SessionSpinInput[]
  weightUpdates: WeightDeltaInput[]
}

/** In small pools (2-3 students), keep minimum pick probability >= 10%. */
export function applySmallPoolCap(weights: number[]): number[] {
  if (weights.length <= 1 || weights.length > 3) return weights
  const total = weights.reduce((s, w) => s + w, 0)
  if (total <= 0) return weights.map(() => 1)
  return weights.map((w) => (w / total < 0.1 ? 0.1 * total : w))
}

/** Cryptographically random weighted selection (runs identically on client & server). */
export function weightedRandomPick(weights: number[]): number {
  const total = weights.reduce((s, w) => s + w, 0)
  if (total <= 0) return 0
  const arr = new Uint32Array(1)
  globalThis.crypto.getRandomValues(arr)
  let r = (arr[0] / 0x100000000) * total
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]
    if (r <= 0) return i
  }
  return weights.length - 1
}

/** Secure 32-bit random seed for landing offset variation. */
export function randomSeed32(): number {
  const arr = new Uint32Array(1)
  globalThis.crypto.getRandomValues(arr)
  return arr[0]
}
