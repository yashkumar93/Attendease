/* eslint-disable @typescript-eslint/no-explicit-any */
'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'

// ─── Algorithm parameters (admin-configurable defaults) ───────────────────────
const W0 = 1.0       // Base weight
const P = 0.20       // Penalty factor on selection
const R = 0.25       // Recovery rate per spin
const W_MIN = 0.02   // Minimum weight floor
const CROSS_SESSION_MEMORY = 5 // How many past sessions influence starting weights

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Secure weighted random pick using crypto.getRandomValues-equivalent on server.
 * Returns the index of the selected student.
 */
function weightedRandomPick(weights: number[]): number {
  const total = weights.reduce((s, w) => s + w, 0)
  // Use crypto.getRandomValues via Node's built-in
  const arr = new Uint32Array(1)
  crypto.getRandomValues(arr)
  let r = (arr[0] / 0xffffffff) * total
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]
    if (r <= 0) return i
  }
  return weights.length - 1
}

/** Apply small-pool cap: in pools of 2–3 students, min weight so p ≥ 10% */
function applySmallPoolCap(weights: number[]): number[] {
  if (weights.length > 3) return weights
  const total = weights.reduce((s, w) => s + w, 0)
  return weights.map((w) => {
    const p = w / total
    if (p < 0.1) return 0.1 * total
    return w
  })
}

// ─── Public server actions ────────────────────────────────────────────────────

/**
 * Get present students + their current weights for a period.
 * Anyone can call this (all portal users can see the wheel).
 */
export async function getWheelPool(periodId: number) {
  const supabase = await createClient()

  // Auth check
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // Get period → class + subject
  const { data: period } = await supabase
    .from('periods')
    .select('id, class_id, subject_id, date')
    .eq('id', periodId)
    .single()
  if (!period) return { error: 'Period not found' }

  // Get present student IDs
  const { data: attendance } = await supabase
    .from('attendance')
    .select('student_id, students(id, name, roll_number)')
    .eq('period_id', periodId)
    .eq('status', 'Present')
  if (!attendance) return { error: 'Could not load attendance' }

  const presentStudents = (attendance as any[]).map((a: any) => ({
    id: a.student_id,
    name: a.students?.name ?? '',
    roll_number: a.students?.roll_number ?? '',
  }))

  if (presentStudents.length === 0) return { pool: [], weights: [] }

  // Load fair weights
  const studentIds = presentStudents.map((s) => s.id)
  const { data: weightRows } = await supabase
    .from('student_fair_weights')
    .select('*')
    .eq('class_id', (period as any).class_id)
    .eq('subject_id', (period as any).subject_id ?? 0)
    .in('student_id', studentIds)

  const weightMap = new Map<number, number>()
  for (const row of (weightRows ?? []) as any[]) {
    weightMap.set(row.student_id, row.weight)
  }

  // Cross-session seeding for students with no weight row yet
  const missingIds = studentIds.filter((id) => !weightMap.has(id))
  if (missingIds.length > 0 && CROSS_SESSION_MEMORY > 0) {
    // Count picks in recent sessions for these students
    const { data: recentSessions } = await supabase
      .from('wheel_sessions')
      .select('id')
      .eq('class_id', (period as any).class_id)
      .eq('subject_id', (period as any).subject_id ?? 0)
      .order('created_at', { ascending: false })
      .limit(CROSS_SESSION_MEMORY)

    const sessionIds = (recentSessions ?? []).map((s: any) => s.id)
    if (sessionIds.length > 0) {
      const { data: recentPicks } = await supabase
        .from('wheel_spins')
        .select('winner_student_id')
        .in('session_id', sessionIds)
        .in('winner_student_id', missingIds)
        .eq('undone', false)

      const pickCounts = new Map<number, number>()
      for (const pick of (recentPicks ?? []) as any[]) {
        pickCounts.set(pick.winner_student_id, (pickCounts.get(pick.winner_student_id) ?? 0) + 1)
      }
      for (const id of missingIds) {
        const k = pickCounts.get(id) ?? 0
        weightMap.set(id, Math.max(W_MIN, W0 * Math.pow(P, k)))
      }
    }
  }

  const weights = presentStudents.map((s) => weightMap.get(s.id) ?? W0)

  return { pool: presentStudents, weights }
}

/**
 * Perform a spin: picks a winner server-side with the fairness algorithm,
 * persists the result, and returns winner + animation seed.
 * fairnessMode: 'smart' | 'random' | 'roundrobin'
 */
export async function performSpin(
  periodId: number,
  sessionId: number | null,
  fairnessMode: 'smart' | 'random' | 'roundrobin' = 'smart',
  hardExcludedIds: number[] = []
) {
  const supabase = await createClient()
  const adminClient = createAdminClient()

  // Independent reads run in parallel (was sequential round-trips)
  const [{ data: { user } }, { data: period }, { data: attendance }] = await Promise.all([
    supabase.auth.getUser(),
    supabase
      .from('periods')
      .select('id, class_id, subject_id, date')
      .eq('id', periodId)
      .single(),
    supabase
      .from('attendance')
      .select('student_id, students(id, name, roll_number)')
      .eq('period_id', periodId)
      .eq('status', 'Present'),
  ])
  if (!user) return { error: 'Not authenticated' }
  if (!period) return { error: 'Period not found' }
  if (!attendance) return { error: 'Could not load attendance' }

  let pool = (attendance as any[])
    .map((a: any) => ({
      id: a.student_id as number,
      name: a.students?.name ?? '',
      roll_number: a.students?.roll_number ?? '',
    }))
    .filter((s) => !hardExcludedIds.includes(s.id))

  if (pool.length === 0) return { error: 'No eligible students in pool' }
  if (pool.length < 2) return { error: 'Need at least 2 present students to spin' }

  // ── Session + weights + counts: all independent → one parallel batch ───────
  const studentIds = pool.map((s) => s.id)
  const sessionPromise = sessionId
    ? Promise.resolve({ id: sessionId as number, isNew: false, failed: false })
    : Promise.resolve(
        adminClient
          .from('wheel_sessions')
          .insert({
            period_id: periodId,
            class_id: (period as any).class_id,
            subject_id: (period as any).subject_id ?? null,
            date: (period as any).date,
            teacher_id: user.id,
            fairness_mode: fairnessMode,
          } as any)
          .select('id')
          .single()
      ).then(({ data, error }: any) => ({ id: data?.id as number, isNew: true, failed: !!error || !data }))

  const [sess, { data: weightRows }, spinCountRes, sessionPicksRes] = await Promise.all([
    sessionPromise,
    adminClient
      .from('student_fair_weights')
      .select('*')
      .eq('class_id', (period as any).class_id)
      .eq('subject_id', (period as any).subject_id ?? 0)
      .in('student_id', studentIds),
    sessionId
      ? adminClient
          .from('wheel_spins')
          .select('id', { count: 'exact', head: true })
          .eq('session_id', sessionId)
      : Promise.resolve({ count: 0 } as any),
    sessionId && fairnessMode === 'roundrobin'
      ? adminClient
          .from('wheel_spins')
          .select('winner_student_id')
          .eq('session_id', sessionId)
          .eq('undone', false)
      : Promise.resolve({ data: [] } as any),
  ])
  if (sess.failed) return { error: 'Could not create wheel session' }
  const activeSessionId = sess.id
  const spinCount: number = (spinCountRes as any).count ?? 0

  const weightMap = new Map<number, number>()
  for (const row of (weightRows ?? []) as any[]) {
    weightMap.set(row.student_id, row.weight)
  }
  // Default to W0 for first-timers
  for (const id of studentIds) {
    if (!weightMap.has(id)) weightMap.set(id, W0)
  }

  // ── Round-robin: exclude already-picked-this-session students ──────────────
  if (fairnessMode === 'roundrobin') {
    const sessionPicks = (sessionPicksRes as any).data

    const pickedThisSession = new Set((sessionPicks ?? []).map((p: any) => p.winner_student_id))
    const eligible = pool.filter((s) => !pickedThisSession.has(s.id))
    if (eligible.length > 0) pool = eligible
    // else all have been picked once → reset (pick from full pool)
  }

  // ── Determine weights for this spin ───────────────────────────────────────
  let weights: number[]
  if (fairnessMode === 'random') {
    weights = pool.map(() => 1)
  } else {
    weights = pool.map((s) => weightMap.get(s.id) ?? W0)
    weights = applySmallPoolCap(weights)
  }

  // Snapshot of weights at spin time
  const weightsSnapshot: Record<number, number> = {}
  pool.forEach((s, i) => { weightsSnapshot[s.id] = weights[i] })

  // ── Pick winner ────────────────────────────────────────────────────────────
  const winnerIndex = weightedRandomPick(weights)
  const winner = pool[winnerIndex]

  // ── Build ONE batched weight upsert (was N sequential awaits) ──────────────
  const rowByStudent = new Map<number, any>()
  for (const r of (weightRows ?? []) as any[]) rowByStudent.set(r.student_id, r)

  let weightsUpsert: PromiseLike<any> = Promise.resolve(null)
  if (fairnessMode === 'smart') {
    const nowIso = new Date().toISOString()
    const allPresentIds = (attendance as any[]).map((a: any) => a.student_id as number)
    const rows = allPresentIds
      .filter((sid) => !hardExcludedIds.includes(sid))
      .map((sid) => {
        const cur = weightMap.get(sid) ?? W0
        const prev = rowByStudent.get(sid)
        const isWinner = sid === winner.id
        const next = isWinner
          ? Math.max(W_MIN, cur * P)
          : Math.min(W0, cur + (W0 - cur) * R)
        return {
          student_id: sid,
          class_id: (period as any).class_id,
          subject_id: (period as any).subject_id ?? 0,
          weight: next,
          last_picked_at: isWinner ? nowIso : (prev?.last_picked_at ?? null),
          pick_count: (prev?.pick_count ?? 0) + (isWinner ? 1 : 0),
        }
      })
    if (rows.length > 0) {
      weightsUpsert = adminClient
        .from('student_fair_weights')
        .upsert(rows as any, { onConflict: 'student_id,class_id,subject_id' })
    }
  }

  // ── Persist spin + weights concurrently ────────────────────────────────────
  const [{ data: spinRow, error: spinErr }] = await Promise.all([
    adminClient
      .from('wheel_spins')
      .insert({
        session_id: activeSessionId,
        spin_no: spinCount + 1,
        winner_student_id: winner.id,
        candidate_ids: pool.map((s) => s.id),
        weights_snapshot: weightsSnapshot,
        undone: false,
        teacher_id: user.id,
      } as any)
      .select('id')
      .single(),
    weightsUpsert,
  ])

  if (spinErr || !spinRow) return { error: 'Could not save spin result' }

  // Animation seed: a stable random number so client builds the same animation each time
  const seedArr = new Uint32Array(1)
  crypto.getRandomValues(seedArr)

  return {
    winner,
    winnerIndex,
    poolSize: pool.length,
    spinId: (spinRow as any).id,
    sessionId: activeSessionId,
    animationSeed: seedArr[0],
    spinNo: spinCount + 1,
  }
}

/** Undo a spin — restores weights to pre-spin state */
export async function undoSpin(spinId: number) {
  const supabase = await createClient()
  const adminClient = createAdminClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // Get spin record
  const { data: spin } = await adminClient
    .from('wheel_spins')
    .select('*, wheel_sessions(class_id, subject_id)')
    .eq('id', spinId)
    .single()
  if (!spin) return { error: 'Spin not found' }

  // Restore weights from snapshot
  const snapshot = (spin as any).weights_snapshot as Record<number, number>
  const { class_id, subject_id } = (spin as any).wheel_sessions

  const restoreRows = Object.entries(snapshot).map(([sidStr, weight]) => ({
    student_id: parseInt(sidStr),
    class_id,
    subject_id: subject_id ?? 0,
    weight,
  }))

  await Promise.all([
    restoreRows.length > 0
      ? adminClient
          .from('student_fair_weights')
          .upsert(restoreRows as any, { onConflict: 'student_id,class_id,subject_id' })
      : Promise.resolve(null),
    adminClient.from('wheel_spins').update({ undone: true } as any).eq('id', spinId),
  ])

  return { success: true }
}

/** Set outcome tag on a spin */
export async function setSpinOutcome(spinId: number, outcomeTag: string) {
  const supabase = await createClient()
  const adminClient = createAdminClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  await adminClient
    .from('wheel_spins')
    .update({ outcome_tag: outcomeTag } as any)
    .eq('id', spinId)

  return { success: true }
}

/** Fetch spin history — visible to everyone on portal */
export async function getWheelHistory(filters?: {
  classId?: number
  subjectId?: number
  date?: string
  limit?: number
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const limit = filters?.limit ?? 100

  let query = supabase
    .from('wheel_spins')
    .select(`
      id, spin_no, outcome_tag, undone, created_at,
      winner_student_id,
      students:winner_student_id(name, roll_number),
      wheel_sessions!inner(id, date, class_id, subject_id, fairness_mode,
        classes:class_id(class_name),
        subjects:subject_id(subject_name),
        profiles:teacher_id(full_name)
      )
    `)
    .eq('undone', false)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (filters?.classId) {
    query = query.eq('wheel_sessions.class_id', filters.classId)
  }
  if (filters?.date) {
    query = query.eq('wheel_sessions.date', filters.date)
  }

  const { data, error } = await query
  if (error) return []
  return (data ?? []) as any[]
}

/** Fairness report: picks per student over a period */
export async function getFairnessReport(classId: number, subjectId?: number) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const { data: weights } = await supabase
    .from('student_fair_weights')
    .select('student_id, weight, pick_count, last_picked_at, students(name, roll_number)')
    .eq('class_id', classId)
    .eq('subject_id', subjectId ?? 0)
    .order('pick_count', { ascending: false })

  return (weights ?? []) as any[]
}
