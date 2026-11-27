/* eslint-disable @typescript-eslint/no-explicit-any */
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SaveWheelSessionPayload } from './algorithm'

const VALID_MODES = new Set(['smart', 'random', 'roundrobin'])

/**
 * Persist an entire Fortune Wheel session (session header + all spins + updated
 * fairness weights) in one batched database operation after the session ends.
 * Idempotent on (period_id, teacher_id, created_at) so retries or unload
 * beacons never create duplicate rows.
 */
export async function persistWheelSession(
  payload: SaveWheelSessionPayload
): Promise<{ success: true; sessionId: number; deduplicated?: boolean } | { error: string; status: number }> {
  if (
    !payload ||
    typeof payload.periodId !== 'number' ||
    !VALID_MODES.has(payload.fairnessMode) ||
    typeof payload.startedAt !== 'string' ||
    !Array.isArray(payload.spins)
  ) {
    return { error: 'Invalid wheel session payload', status: 400 }
  }

  // Nothing picked (or everything undone) — nothing to store.
  if (payload.spins.length === 0) {
    return { success: true, sessionId: 0 }
  }

  const supabase = await createClient()
  const adminClient = createAdminClient()

  const [{ data: { user } }, { data: period }] = await Promise.all([
    supabase.auth.getUser(),
    supabase
      .from('periods')
      .select('id, class_id, subject_id, date')
      .eq('id', payload.periodId)
      .single(),
  ])

  if (!user) return { error: 'Not authenticated', status: 401 }
  if (!period) return { error: 'Period not found', status: 404 }

  const classId = (period as any).class_id as number
  const subjectId = ((period as any).subject_id as number | null) ?? 0

  // Prevent duplicate session inserts if pagehide beacon + close handler ever overlap
  const { data: existingSession } = await adminClient
    .from('wheel_sessions')
    .select('id')
    .eq('period_id', payload.periodId)
    .eq('teacher_id', user.id)
    .eq('created_at', payload.startedAt)
    .maybeSingle()

  if (existingSession) {
    return { success: true, sessionId: (existingSession as any).id, deduplicated: true }
  }

  // Run weight lookup in parallel with session insert if we have smart-fair weight updates
  const updates = Array.isArray(payload.weightUpdates) ? payload.weightUpdates : []
  const studentIds = updates.map((u) => u.studentId)

  const [{ data: newSession, error: sessErr }, { data: existingWeightRows }] = await Promise.all([
    adminClient
      .from('wheel_sessions')
      .insert({
        period_id: payload.periodId,
        class_id: classId,
        subject_id: (period as any).subject_id ?? null,
        date: (period as any).date,
        teacher_id: user.id,
        fairness_mode: payload.fairnessMode,
        created_at: payload.startedAt,
      } as any)
      .select('id')
      .single(),
    studentIds.length > 0
      ? adminClient
          .from('student_fair_weights')
          .select('student_id, pick_count, last_picked_at')
          .eq('class_id', classId)
          .eq('subject_id', subjectId)
          .in('student_id', studentIds)
      : Promise.resolve({ data: [] } as any),
  ])

  if (sessErr || !newSession) {
    return { error: 'Could not save wheel session', status: 500 }
  }

  const sessionId = (newSession as any).id as number

  const spinRows = payload.spins.map((spin, index) => ({
    session_id: sessionId,
    spin_no: index + 1,
    winner_student_id: spin.winnerStudentId,
    candidate_ids: spin.candidateIds,
    weights_snapshot: spin.weightsSnapshot,
    outcome_tag: spin.outcomeTag ?? null,
    undone: false,
    teacher_id: user.id,
    created_at: spin.createdAt,
  }))

  let weightsUpsert: PromiseLike<any> = Promise.resolve({ error: null })
  if (updates.length > 0) {
    const existingMap = new Map<number, { pick_count: number; last_picked_at: string | null }>()
    for (const row of (existingWeightRows ?? []) as any[]) {
      existingMap.set(row.student_id, row)
    }
    const upsertRows = updates.map((u) => {
      const prev = existingMap.get(u.studentId)
      return {
        student_id: u.studentId,
        class_id: classId,
        subject_id: subjectId,
        weight: u.weight,
        pick_count: (prev?.pick_count ?? 0) + u.pickDelta,
        last_picked_at: u.lastPickedAt ?? prev?.last_picked_at ?? null,
      }
    })
    weightsUpsert = adminClient
      .from('student_fair_weights')
      .upsert(upsertRows as any, { onConflict: 'student_id,class_id,subject_id' })
  }

  const [{ error: spinsErr }, { error: weightsErr }] = await Promise.all([
    adminClient.from('wheel_spins').insert(spinRows as any),
    weightsUpsert,
  ])

  if (spinsErr) {
    return { error: 'Could not save wheel spins', status: 500 }
  }
  if (weightsErr) {
    return { error: 'Saved spins, but could not update fairness weights', status: 500 }
  }

  return { success: true, sessionId }
}
