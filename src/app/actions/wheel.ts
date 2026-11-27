'use server'
/* eslint-disable @typescript-eslint/no-explicit-any */

import { createClient } from '@/lib/supabase/server'
import {
  W0,
  P,
  W_MIN,
  CROSS_SESSION_MEMORY,
  type SaveWheelSessionPayload,
} from '@/lib/wheel/algorithm'
import { persistWheelSession } from '@/lib/wheel/saveSession'

export interface WheelSessionSummary {
  id: number
  date: string
  created_at: string
  fairness_mode: string
  period_id: number
  class_name: string
  subject_name: string | null
  teacher_name: string | null
  spin_count: number
}

export interface WheelSessionSpinRow {
  id: number
  spin_no: number
  outcome_tag: string | null
  created_at: string
  winner_student_id: number
  student_name: string
  roll_number: string
}

/**
 * Get present students + their current weights for a period.
 * Called once when opening the wheel — subsequent spins run in memory.
 */
export async function getWheelPool(periodId: number) {
  const supabase = await createClient()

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

  const presentStudents = (attendance as any[]).map((a: any) => ({
    id: a.student_id as number,
    name: a.students?.name ?? '',
    roll_number: a.students?.roll_number ?? '',
  }))

  if (presentStudents.length === 0) return { pool: [], weights: [] }

  const studentIds = presentStudents.map((s) => s.id)
  const classId = (period as any).class_id
  const subjectId = (period as any).subject_id ?? 0

  const { data: weightRows } = await supabase
    .from('student_fair_weights')
    .select('student_id, weight')
    .eq('class_id', classId)
    .eq('subject_id', subjectId)
    .in('student_id', studentIds)

  const weightMap = new Map<number, number>()
  for (const row of (weightRows ?? []) as any[]) {
    weightMap.set(row.student_id, row.weight)
  }

  // Cross-session seeding for students with no weight row yet
  const missingIds = studentIds.filter((id) => !weightMap.has(id))
  if (missingIds.length > 0 && CROSS_SESSION_MEMORY > 0) {
    const { data: recentSessions } = await supabase
      .from('wheel_sessions')
      .select('id')
      .eq('class_id', classId)
      .eq('subject_id', subjectId)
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

/** Lightweight metadata for a period (used by the phone remote UI). */
export async function getWheelSessionMeta(periodId: number) {
  const supabase = await createClient()
  const [{ data: { user } }, { data: period }] = await Promise.all([
    supabase.auth.getUser(),
    supabase
      .from('periods')
      .select('id, date, period_number, classes(class_name), subjects(subject_name)')
      .eq('id', periodId)
      .single(),
  ])

  if (!user) return { error: 'Not authenticated' }
  if (!period) return { error: 'Period not found' }

  const p = period as any
  const className = p.classes?.class_name ?? 'Class'
  const subjectName = p.subjects?.subject_name ?? null
  const label = subjectName ? `${className} · ${subjectName}` : className

  return {
    userId: user.id,
    periodId,
    label,
    date: p.date as string,
  }
}

/** Save the entire wheel session + spins + updated weights after the session ends. */
export async function saveWheelSession(payload: SaveWheelSessionPayload) {
  const res = await persistWheelSession(payload)
  if ('error' in res) return { error: res.error }
  return res
}

/**
 * Fetch wheel sessions grouped by date/time (no individual spin rows fetched here).
 * Clicking a session calls getSessionSpins(sessionId) on demand.
 */
export async function getWheelSessions(limit = 150): Promise<WheelSessionSummary[]> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const { data, error } = await supabase
    .from('wheel_sessions')
    .select(`
      id, date, fairness_mode, created_at, period_id,
      classes:class_id(class_name),
      subjects:subject_id(subject_name),
      profiles:teacher_id(full_name),
      wheel_spins(count)
    `)
    .order('date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error || !data) return []

  return (data as any[])
    .map((row: any): WheelSessionSummary => ({
      id: row.id,
      date: row.date,
      created_at: row.created_at,
      fairness_mode: row.fairness_mode ?? 'smart',
      period_id: row.period_id,
      class_name: row.classes?.class_name ?? 'Class',
      subject_name: row.subjects?.subject_name ?? null,
      teacher_name: row.profiles?.full_name ?? null,
      spin_count: Array.isArray(row.wheel_spins) ? (row.wheel_spins[0]?.count ?? 0) : 0,
    }))
    .filter((s) => s.spin_count > 0)
}

/** Fetch all non-undone spins for one session — only called when a session is clicked. */
export async function getSessionSpins(sessionId: number): Promise<WheelSessionSpinRow[]> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const { data, error } = await supabase
    .from('wheel_spins')
    .select(`
      id, spin_no, outcome_tag, created_at, winner_student_id,
      students:winner_student_id(name, roll_number)
    `)
    .eq('session_id', sessionId)
    .eq('undone', false)
    .order('spin_no', { ascending: true })
    .order('created_at', { ascending: true })

  if (error || !data) return []

  return (data as any[]).map((row: any): WheelSessionSpinRow => ({
    id: row.id,
    spin_no: row.spin_no,
    outcome_tag: row.outcome_tag ?? null,
    created_at: row.created_at,
    winner_student_id: row.winner_student_id,
    student_name: row.students?.name ?? 'Unknown',
    roll_number: row.students?.roll_number ?? '',
  }))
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
