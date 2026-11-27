import type { FairnessMode, WheelStudent } from './algorithm'

export interface WheelRemoteState {
  phase: 'idle' | 'spinning' | 'result'
  activeCount: number
  spinCount: number
  lastSpinNo: number
  lastWinner: WheelStudent | null
  winnerColor: string | null
  winnerTag: string | null
  showWinnerPopup: boolean
  fairnessMode: FairnessMode
  spinDuration: number
  soundOn: boolean
  saving: boolean
  periodLabel?: string
}

export type WheelRemoteCommand =
  | { action: 'spin' }
  | { action: 'skip' }
  | { action: 'outcome'; tag: string }
  | { action: 'undo' }
  | { action: 'dismiss' }
  | { action: 'show_result' }
  | { action: 'set_mode'; mode: FairnessMode }
  | { action: 'set_duration'; duration: number }
  | { action: 'set_sound'; soundOn: boolean }
  | { action: 'close_wheel' }

export interface WheelDiscoveryMeta {
  periodId: number
  periodLabel: string
  startedAt: string
}

export const OUTCOME_OPTIONS = ['Answered', 'Skipped', 'Confused', 'No response'] as const

export const FAIRNESS_MODES: { mode: FairnessMode; label: string; help: string }[] = [
  {
    mode: 'smart',
    label: 'Smart fair',
    help: 'Recently picked students become less likely, then recover over the next few spins.',
  },
  {
    mode: 'random',
    label: 'Random',
    help: 'Every student has exactly the same chance on every spin.',
  },
  {
    mode: 'roundrobin',
    label: 'Round robin',
    help: 'Nobody is picked twice until everyone present has been picked once.',
  },
]

export function syncChannelName(userId: string, periodId: number): string {
  return `wheel-sync:${userId}:${periodId}`
}

export function discoveryChannelName(userId: string): string {
  return `wheel-discovery:${userId}`
}
