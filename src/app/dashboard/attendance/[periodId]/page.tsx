/* eslint-disable @typescript-eslint/no-explicit-any */
'use client'

import { useState, useEffect, useTransition, useRef } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import {
  submitAttendance,
  updateAttendanceStatus,
  savePeriodAttendanceEdit,
  getAttendanceHistory,
  getPeriodAuditTrail,
} from '@/app/actions/attendance'
import { getWheelPool } from '@/app/actions/wheel'
import { useToast } from '@/components/ui/ToastProvider'
import { Modal } from '@/components/ui/Modal'
import { FortuneWheel } from '@/components/ui/FortuneWheel'
import type { Student } from '@/lib/types/database'

interface PeriodDetail {
  id: number
  period_number?: number | null
  date: string
  start_time: string
  end_time: string
  period_type: string
  classes: { class_name: string } | null
  subjects: { subject_name: string } | null
  profiles: { full_name: string } | null
}

interface AttendanceRow {
  id: number
  student_id: number
  status: string
  marked_by: string
  marked_at: string
  last_modified_by: string | null
  last_modified_at: string | null
  remark: string | null
  students: { id: number; name: string; roll_number: string; status: string }
  markedByProfile?: { full_name: string } | null
  lastModifiedByProfile?: { full_name: string } | null
}

interface HistoryRow {
  id: number
  previous_status: string | null
  new_status: string
  changed_at: string
  remark: string | null
  profiles: { full_name: string }
}

export default function AttendancePage() {
  const params = useParams()
  const router = useRouter()
  const periodId = parseInt(params.periodId as string)
  const supabase = createClient()
  const { showToast } = useToast()
  const [isPending, startTransition] = useTransition()

  const [userRole, setUserRole] = useState<'admin' | 'instructor' | null>(null)
  const [period, setPeriod] = useState<PeriodDetail | null>(null)
  const [students, setStudents] = useState<Student[]>([])
  const [existingAttendance, setExistingAttendance] = useState<AttendanceRow[]>([])
  const [absentIds, setAbsentIds] = useState<Set<number>>(new Set())
  const [attendanceFilter, setAttendanceFilter] = useState<'all' | 'present' | 'absent' | 'remarks'>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [isEditing, setIsEditing] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitted, setSubmitted] = useState(false)
  const [profileNames, setProfileNames] = useState<Map<string, string>>(new Map())
  const [profileInfo, setProfileInfo] = useState<Map<string, { name: string; role: string }>>(new Map())
  const profileCacheRef = useRef<Map<string, { name: string; role: string }>>(new Map())

  // Single student edit modal
  const [studentEditModal, setStudentEditModal] = useState<{
    record: AttendanceRow
    targetStatus: 'Present' | 'Absent'
    remark: string
  } | null>(null)

  // History modal
  const [historyModal, setHistoryModal] = useState<{ attendanceId: number; studentName: string } | null>(null)
  const [history, setHistory] = useState<HistoryRow[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  // Period Audit Drawer
  const [periodAuditOpen, setPeriodAuditOpen] = useState(false)
  const [periodAuditLogs, setPeriodAuditLogs] = useState<any[]>([])
  const [periodAuditLoading, setPeriodAuditLoading] = useState(false)

  // Fortune Wheel
  const [wheelOpen, setWheelOpen] = useState(false)
  const [wheelPool, setWheelPool] = useState<{ id: number; name: string; roll_number: string }[]>([])
  const [wheelWeights, setWheelWeights] = useState<number[]>([])
  const [wheelLoading, setWheelLoading] = useState(false)

  // Navigate back to overview preserving the opened period's date
  const handleBack = () => {
    if (period?.date) {
      const targetPath = userRole === 'instructor'
        ? `/dashboard/instructor/attendance?date=${period.date}`
        : `/dashboard/admin/attendance?date=${period.date}`
      router.push(targetPath)
    } else {
      router.back()
    }
  }

  const fetchAttendanceData = async () => {
    const { data: attendanceData } = await supabase
      .from('attendance')
      .select('*, students(id, name, roll_number, status)')
      .eq('period_id', periodId)

    if (attendanceData && attendanceData.length > 0) {
      const activeAttendance = (attendanceData as AttendanceRow[]).filter(
        (a) => a.students?.status !== 'inactive'
      )
      setExistingAttendance(activeAttendance)
      setSubmitted(true)
      const absent = new Set(
        activeAttendance.filter((a) => a.status === 'Absent').map((a) => a.student_id)
      )
      setAbsentIds(absent)

      // Fetch profile names and roles for marked_by and last_modified_by UUIDs (cached)
      const userIds = new Set<string>()
      for (const record of attendanceData as any[]) {
        if (record.marked_by) userIds.add(record.marked_by)
        if (record.last_modified_by) userIds.add(record.last_modified_by)
      }

      const missingIds = Array.from(userIds).filter((id) => !profileCacheRef.current.has(id))
      if (missingIds.length > 0) {
        const { data: profiles } = await supabase
          .from('profiles')
          .select('id, full_name, role')
          .in('id', missingIds)
        if (profiles) {
          for (const p of profiles as any[]) {
            profileCacheRef.current.set(p.id, { name: p.full_name, role: p.role })
          }
        }
      }

      if (profileCacheRef.current.size > 0) {
        const nameMap = new Map<string, string>()
        const infoMap = new Map<string, { name: string; role: string }>()
        for (const [id, info] of profileCacheRef.current.entries()) {
          nameMap.set(id, info.name)
          infoMap.set(id, info)
        }
        setProfileNames(nameMap)
        setProfileInfo(infoMap)
      }
    }
  }

  useEffect(() => {
    async function load() {
      setLoading(true)

      // Get user & role
      const { data: { user } } = await supabase.auth.getUser()
      if (user) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('role')
          .eq('id', user.id)
          .single()
        if (profile) setUserRole(profile.role as 'admin' | 'instructor')
      }

      // Load period details
      const { data: periodData } = await supabase
        .from('periods')
        .select('*, classes(class_name), subjects(subject_name), profiles(full_name)')
        .eq('id', periodId)
        .single()

      if (!periodData) {
        showToast('Period not found', 'error')
        router.push('/dashboard')
        return
      }

      setPeriod(periodData as PeriodDetail)

      // Load students for this class
      const { data: studentsData } = await supabase
        .from('students')
        .select('*')
        .eq('class_id', (periodData as any).class_id)
        .eq('status', 'active')
        .order('roll_number')

      if (studentsData) setStudents(studentsData as any)

      // Check existing attendance
      await fetchAttendanceData()

      setLoading(false)
    }
    load()
  }, [periodId])

  // Live synchronization across all admins and instructors
  useEffect(() => {
    const channel = supabase
      .channel(`attendance-period-${periodId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'attendance', filter: `period_id=eq.${periodId}` },
        () => {
          fetchAttendanceData()
        }
      )
      .on(
        'broadcast',
        { event: 'attendance-updated' },
        (msg: any) => {
          fetchAttendanceData()
          if (msg?.payload?.actorName) {
            showToast(`Synced: ${msg.payload.actorName} updated attendance/remarks`, 'info')
          }
        }
      )
      .subscribe()

    return () => {
      supabase.removeChannel(channel)
    }
  }, [periodId])

  const broadcastAttendanceChange = async (description?: string) => {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      const actorName = (user && profileNames.get(user.id)) || userRole || 'Staff member'
      const channel = supabase.channel(`attendance-period-${periodId}`)
      await channel.send({
        type: 'broadcast',
        event: 'attendance-updated',
        payload: { periodId, actorName, description, timestamp: Date.now() },
      })
      const auditChannel = supabase.channel('audit-trail-sync')
      await auditChannel.send({
        type: 'broadcast',
        event: 'audit-sync',
        payload: { periodId, actorName, description, timestamp: Date.now() },
      })
    } catch {
      // Fail-soft on broadcast
    }
  }

  const toggleAbsent = (studentId: number) => {
    setAbsentIds((prev) => {
      const next = new Set(prev)
      if (next.has(studentId)) next.delete(studentId)
      else next.add(studentId)
      return next
    })
  }

  // Initial Submit
  const handleSubmit = () => {
    startTransition(async () => {
      const result = await submitAttendance(periodId, Array.from(absentIds))
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast('Attendance submitted')
        await fetchAttendanceData()
        await broadcastAttendanceChange('Submitted initial period attendance')
      }
    })
  }

  // Save full batch edit mode
  const handleSaveBatchEdit = () => {
    startTransition(async () => {
      const result = await savePeriodAttendanceEdit(
        periodId,
        Array.from(absentIds),
        userRole === 'admin' ? 'Corrected by Admin' : 'Corrected by Instructor'
      )
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast('Changes saved')
        setIsEditing(false)
        await fetchAttendanceData()
        await broadcastAttendanceChange('Saved batch attendance edits')
      }
    })
  }

  // Save single student correction with reason
  const handleSaveSingleCorrection = () => {
    if (!studentEditModal) return
    startTransition(async () => {
      const result = await updateAttendanceStatus(
        studentEditModal.record.id,
        studentEditModal.targetStatus,
        studentEditModal.remark
      )
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast(`Saved remark & status for ${studentEditModal.record.students.name}`)
        setStudentEditModal(null)
        await fetchAttendanceData()
        await broadcastAttendanceChange(`Updated ${studentEditModal.record.students.name}: ${studentEditModal.targetStatus}`)
      }
    })
  }

  const openStudentCorrection = (record: AttendanceRow, mode: 'status' | 'remark' = 'status') => {
    setStudentEditModal({
      record,
      targetStatus: mode === 'status'
        ? (record.status === 'Present' ? 'Absent' : 'Present')
        : (record.status as 'Present' | 'Absent'),
      remark: record.remark || '',
    })
  }

  const loadPeriodAuditTrail = async () => {
    setPeriodAuditOpen(true)
    setPeriodAuditLoading(true)
    try {
      const logs = await getPeriodAuditTrail(periodId)
      setPeriodAuditLogs(logs)
    } catch {
      showToast('Unable to load period audit history', 'error')
    } finally {
      setPeriodAuditLoading(false)
    }
  }

  const openWheel = async () => {
    if (!submitted) {
      showToast('Please submit attendance first before spinning the wheel', 'error')
      return
    }
    setWheelLoading(true)
    try {
      const result = await getWheelPool(periodId)
      if ('error' in result) {
        showToast(result.error ?? 'Unknown error', 'error')
        return
      }
      if (!result.pool || result.pool.length < 2) {
        showToast('At least 2 students must be present to spin the wheel', 'error')
        return
      }
      setWheelPool(result.pool)
      setWheelWeights(result.weights ?? [])
      setWheelOpen(true)
    } catch {
      showToast('Unable to load wheel data', 'error')
    } finally {
      setWheelLoading(false)
    }
  }

  const viewHistory = async (attendanceId: number, studentName: string) => {
    setHistoryModal({ attendanceId, studentName })
    setHistoryLoading(true)
    try {
      const data = await getAttendanceHistory(attendanceId)
      setHistory(data as HistoryRow[])
    } catch {
      showToast('Unable to load modification history. Check your connection and try again.', 'error')
    }
    setHistoryLoading(false)
  }

  const handleExportThisPeriod = async () => {
    try {
      showToast('Preparing export…')
      const res = await fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodId }),
      })
      if (!res.ok) {
        const err = await res.json()
        showToast(err.error || 'Unable to export period attendance. Please try again.', 'error')
        return
      }
      const blob = await res.blob()
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `attendance_${period?.date}_period_${periodId}.csv`
      document.body.appendChild(a)
      a.click()
      window.URL.revokeObjectURL(url)
      a.remove()
      showToast('Attendance exported')
    } catch {
      showToast('Unable to export period attendance. Please try again.', 'error')
    }
  }

  const absentCount = students.filter((s) => absentIds.has(s.id)).length
  const presentCount = students.length - absentCount
  const remarkCount = existingAttendance.filter((a) => Boolean(a.remark && a.remark.trim())).length

  const filteredStudents = students.filter((student) => {
    const isAbsent = absentIds.has(student.id)
    const record = existingAttendance.find((a) => a.student_id === student.id)
    if (attendanceFilter === 'present' && isAbsent) return false
    if (attendanceFilter === 'absent' && !isAbsent) return false
    if (attendanceFilter === 'remarks' && (!record || !record.remark || !record.remark.trim())) return false
    if (!searchQuery) return true
    const q = searchQuery.toLowerCase().trim()
    const matchName = student.name.toLowerCase().includes(q)
    const matchRoll = student.roll_number.toLowerCase().includes(q)
    const matchRemark = record?.remark?.toLowerCase().includes(q) || false
    return matchName || matchRoll || matchRemark
  })

  if (loading) {
    return (
      <div className="animate-fade-in space-y-4">
        <div className="skeleton h-20 rounded-xl" />
        <div className="skeleton h-12 rounded-xl" />
        {[...Array(8)].map((_, i) => <div key={i} className="skeleton h-14 rounded-xl" />)}
      </div>
    )
  }

  return (
    <div className="animate-fade-in">
      {/* Period header */}
      <div className="card p-5 sm:p-6 mb-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 mb-1.5">
              <button onClick={handleBack} className="btn btn-secondary btn-icon btn-sm" aria-label="Go back">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
                </svg>
              </button>
              <h1 className="text-xl sm:text-2xl font-semibold text-ink tracking-tight text-balance">
                {period?.period_number ? `Period ${period.period_number}` : 'Period'}
                {period?.subjects?.subject_name ? ` · ${period.subjects.subject_name}` : ''}
                {period?.classes?.class_name ? ` — ${period.classes.class_name}` : ''}
              </h1>
              {userRole === 'admin' && (
                <span className="badge badge-pill text-[11px] bg-surface-cream-strong text-ink">
                  Admin
                </span>
              )}
              {userRole === 'instructor' && (
                <span className="badge badge-pill text-[11px] bg-[#f0f6ff] text-[#0066cc] border border-[#0066cc]/20">
                  Instructor
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-muted ms-8 sm:ms-10">
              <span className="font-mono tabular-nums">{period?.date}</span>
              <span className="font-mono tabular-nums">{period?.start_time?.slice(0, 5)} – {period?.end_time?.slice(0, 5)}</span>
              <span>{period?.profiles?.full_name}</span>
              <span className="badge badge-pill text-[10px]">{period?.period_type}</span>
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#f0f6ff] text-[#0066cc] border border-[#0066cc]/20">
                <span className="w-1.5 h-1.5 rounded-full bg-[#0066cc] animate-pulse" />
                Live Sync
              </span>
            </div>
          </div>
          <div className="flex items-center justify-around sm:justify-end gap-2 sm:gap-3 w-full sm:w-auto mt-2 sm:mt-0 pt-3 sm:pt-0 border-t sm:border-t-0 border-hairline">
            <button
              type="button"
              onClick={() => setAttendanceFilter('present')}
              aria-pressed={attendanceFilter === 'present'}
              className={`text-center min-w-[58px] px-3 py-1.5 rounded-lg border transition-colors duration-150 ease-out cursor-pointer ${
                attendanceFilter === 'present'
                  ? 'bg-[#f0f6ff] border-[#0066cc]/40'
                  : 'border-transparent hover:bg-surface-soft/60'
              }`}
              title="Click to view present students"
            >
              <p className="font-mono text-2xl sm:text-3xl font-medium text-success-foreground tabular-nums">{presentCount}</p>
              <p className="text-[10px] font-medium text-muted">Present</p>
            </button>
            <button
              type="button"
              onClick={() => setAttendanceFilter('absent')}
              aria-pressed={attendanceFilter === 'absent'}
              className={`text-center min-w-[58px] px-3 py-1.5 rounded-lg border transition-colors duration-150 ease-out cursor-pointer ${
                attendanceFilter === 'absent'
                  ? 'bg-danger-light/60 border-danger/40 shadow-xs'
                  : 'border-transparent hover:bg-surface-soft/60'
              }`}
              title="Click to view absent students"
            >
              <p className="font-mono text-2xl sm:text-3xl font-medium text-danger-foreground tabular-nums">{absentCount}</p>
              <p className="text-[10px] font-medium text-muted">Absent</p>
            </button>
            <button
              type="button"
              onClick={() => setAttendanceFilter('all')}
              aria-pressed={attendanceFilter === 'all'}
              className={`text-center min-w-[58px] px-3 py-1.5 rounded-lg border transition-colors duration-150 ease-out cursor-pointer ${
                attendanceFilter === 'all'
                  ? 'bg-surface-cream-strong border-hairline shadow-xs'
                  : 'border-transparent hover:bg-surface-soft/60'
              }`}
              title="Click to view all students"
            >
              <p className="font-mono text-2xl sm:text-3xl font-medium text-ink tabular-nums">{students.length}</p>
              <p className="text-[10px] font-medium text-muted">Total</p>
            </button>
          </div>
        </div>
      </div>

      {/* Editing Mode Banner */}
      {isEditing && (
        <div className="mb-5 p-4 rounded-lg bg-surface-card border-s-4 border-s-accent-amber border border-hairline flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 animate-fade-in">
          <div className="flex items-center gap-2.5 text-ink">
            <span className="w-2.5 h-2.5 rounded-full bg-accent-amber animate-pulse" />
            <div>
              <p className="font-medium text-sm text-ink">Editing attendance</p>
              <p className="text-xs text-muted">
                Select any student to toggle between present and absent. Changes will be recorded in the audit trail.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-auto">
            <button
              onClick={() => {
                setIsEditing(false)
                const absent = new Set(
                  (existingAttendance as any[]).filter((a: any) => a.status === 'Absent').map((a: any) => a.student_id)
                )
                setAbsentIds(absent)
              }}
              className="btn btn-secondary btn-sm"
            >
              Cancel
            </button>
            <button
              onClick={handleSaveBatchEdit}
              disabled={isPending}
              className="btn btn-primary btn-sm"
            >
              {isPending ? 'Saving…' : 'Save all changes'}
            </button>
          </div>
        </div>
      )}

      {/* Sticky Action Bar (Tabs + Search + Edit / Submit / Audit) */}
      <div className="sticky top-[calc(44px+env(safe-area-inset-top,0px))] lg:top-0 z-20 bg-canvas/95 backdrop-blur-md p-3.5 sm:p-4 rounded-2xl border border-hairline/80 mb-6 shadow-xs flex flex-col gap-3">
        {/* Top Row: Status Filter Tabs & Action Buttons */}
        <div className="flex flex-wrap gap-3 items-center justify-between">
          {/* Status Filter Tabs */}
          <div
            role="tablist"
            aria-label="Filter students by status"
            className="inline-flex p-1 bg-surface-card border border-hairline rounded-xl overflow-x-auto max-w-full flex-shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={attendanceFilter === 'all'}
              onClick={() => setAttendanceFilter('all')}
              className={`px-3 py-1.5 rounded-lg text-xs transition-colors duration-150 ease-out flex items-center gap-2 cursor-pointer whitespace-nowrap ${
                attendanceFilter === 'all'
                  ? 'bg-canvas text-ink shadow-xs font-semibold border border-hairline'
                  : 'text-muted hover:text-ink font-medium'
              }`}
            >
              <span>All</span>
              <span
                className={`font-mono text-[11px] px-1.5 py-0.5 rounded ${
                  attendanceFilter === 'all' ? 'bg-surface-soft text-ink font-semibold' : 'bg-surface-soft/60 text-muted'
                }`}
              >
                {students.length}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={attendanceFilter === 'present'}
              onClick={() => setAttendanceFilter('present')}
              className={`px-3 py-1.5 rounded-lg text-xs transition-colors duration-150 ease-out flex items-center gap-2 cursor-pointer whitespace-nowrap ${
                attendanceFilter === 'present'
                  ? 'bg-[#0066cc] text-white font-semibold'
                  : 'text-muted hover:text-ink font-medium'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <span className={`w-1.5 h-1.5 rounded-full ${attendanceFilter === 'present' ? 'bg-white' : 'bg-[#0066cc]'}`} />
                Present
              </span>
              <span
                className={`font-mono text-[11px] px-1.5 py-0.5 rounded ${
                  attendanceFilter === 'present' ? 'bg-white/20 text-white font-semibold' : 'bg-surface-soft/60 text-muted'
                }`}
              >
                {presentCount}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={attendanceFilter === 'absent'}
              onClick={() => setAttendanceFilter('absent')}
              className={`px-3 py-1.5 rounded-lg text-xs transition-colors duration-150 ease-out flex items-center gap-2 cursor-pointer whitespace-nowrap ${
                attendanceFilter === 'absent'
                  ? 'bg-danger text-white shadow-xs font-semibold'
                  : 'text-muted hover:text-ink font-medium'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <span className={`w-1.5 h-1.5 rounded-full ${attendanceFilter === 'absent' ? 'bg-rose-200' : 'bg-danger'}`} />
                Absent
              </span>
              <span
                className={`font-mono text-[11px] px-1.5 py-0.5 rounded ${
                  attendanceFilter === 'absent' ? 'bg-white/20 text-white font-semibold' : 'bg-surface-soft/60 text-muted'
                }`}
              >
                {absentCount}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={attendanceFilter === 'remarks'}
              onClick={() => setAttendanceFilter('remarks')}
              className={`px-3 py-1.5 rounded-lg text-xs transition-colors duration-150 ease-out flex items-center gap-2 cursor-pointer whitespace-nowrap ${
                attendanceFilter === 'remarks'
                  ? 'bg-ink text-canvas shadow-xs font-semibold'
                  : 'text-muted hover:text-ink font-medium'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <span className="text-xs">💬</span>
                Remarks
              </span>
              <span
                className={`font-mono text-[11px] px-1.5 py-0.5 rounded ${
                  attendanceFilter === 'remarks' ? 'bg-white/20 text-white font-semibold' : 'bg-surface-soft/60 text-muted'
                }`}
              >
                {remarkCount}
              </span>
            </button>
          </div>

          {/* Action Buttons */}
          {!submitted ? (
            <button
              onClick={handleSubmit}
              disabled={isPending}
              className="btn btn-primary btn-sm btn-has-leading-icon whitespace-nowrap flex-shrink-0"
            >
              {isPending ? (
                <span className="flex items-center gap-2">
                  <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                  Submitting…
                </span>
              ) : (
                <>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  Submit attendance
                </>
              )}
            </button>
          ) : !isEditing ? (
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <div className="flex items-center gap-1.5 text-xs text-success-foreground font-medium px-2.5 py-1.5 bg-success-light border border-success/30 rounded-lg whitespace-nowrap">
                <svg className="w-4 h-4 flex-shrink-0 text-success" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                Submitted
              </div>
              <button
                onClick={() => setIsEditing(true)}
                className="btn btn-primary btn-sm btn-has-leading-icon flex items-center gap-1.5 whitespace-nowrap"
                title="Edit all attendance statuses"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10" />
                </svg>
                Edit attendance
              </button>
              <button
                onClick={loadPeriodAuditTrail}
                className="btn btn-secondary btn-sm btn-has-leading-icon flex items-center gap-1.5 whitespace-nowrap"
                title="View period audit history & remarks"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                Period audit
              </button>
              <button
                onClick={handleExportThisPeriod}
                className="btn btn-secondary btn-sm btn-has-leading-icon flex items-center gap-1.5 whitespace-nowrap"
                title="Export this period's attendance as CSV"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                </svg>
                Export CSV
              </button>
              <button
                onClick={openWheel}
                disabled={wheelLoading}
                className="btn btn-sm btn-has-leading-icon flex items-center gap-1.5 whitespace-nowrap bg-[#1d1d1f] hover:bg-[#333336] text-white border-[#1d1d1f]"
                title="Spin the Fortune Wheel to pick a present student"
              >
                {wheelLoading ? (
                  <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
                    <circle cx="12" cy="12" r="9" />
                    <circle cx="12" cy="12" r="2" />
                    <path strokeLinecap="round" d="M12 3v7M12 14v7M4.2 7.5l6.1 3.5M13.7 13l6.1 3.5M19.8 7.5L13.7 11M10.3 13l-6.1 3.5" />
                  </svg>
                )}
                Spin the Wheel
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-warning-foreground bg-warning-light border border-warning/30 px-2.5 py-1 rounded-lg">
                <span className="w-1.5 h-1.5 rounded-full bg-accent-amber animate-pulse" />
                Batch editing
              </span>
            </div>
          )}
        </div>

        {/* Bottom Row: Full-width Search Input */}
        <div className="relative w-full">
          <div className="absolute start-4 top-1/2 -translate-y-1/2 pointer-events-none text-muted flex items-center justify-center z-10">
            <svg className="w-4 h-4 text-muted" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
            </svg>
          </div>
          <input
            type="text"
            aria-label="Search students by name, roll number, or remark"
            placeholder={
              attendanceFilter === 'all'
                ? 'Search students by name, roll number, or remark…'
                : `Search within ${attendanceFilter} students…`
            }
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            style={{ paddingLeft: '44px', paddingRight: searchQuery ? '96px' : '40px' }}
            className="input input-search w-full text-sm h-11"
          />
          <div className="absolute end-3.5 top-1/2 -translate-y-1/2 flex items-center gap-1.5 z-10">
            {searchQuery && (
              <>
                <span className="text-[11px] font-mono text-muted tabular-nums hidden sm:inline">
                  {filteredStudents.length} match{filteredStudents.length === 1 ? '' : 'es'}
                </span>
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="text-muted hover:text-ink text-xs p-1 rounded-full hover:bg-surface-soft transition-colors cursor-pointer"
                  aria-label="Clear search"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Student roster */}
      <div className="space-y-2">
        {filteredStudents.map((student) => {
          const isAbsent = absentIds.has(student.id)
          const attendanceRecord = existingAttendance.find((a) => a.student_id === student.id)
          const wasModified = attendanceRecord?.last_modified_at

          return (
            <div
              key={student.id}
              onClick={() => {
                // If in edit mode or initial marking, clicking toggles status
                if (isEditing || !submitted) {
                  toggleAbsent(student.id)
                } else if (submitted && attendanceRecord) {
                  openStudentCorrection(attendanceRecord, 'status')
                }
              }}
              className={`attendance-card card p-4 cursor-pointer ${
                isAbsent
                  ? 'border-danger/40 bg-danger-light/50 hover:border-danger/60'
                  : 'border-success/20 bg-success-light/30 hover:border-success/40'
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      if (isEditing || !submitted) {
                        toggleAbsent(student.id)
                      } else if (submitted && attendanceRecord) {
                        openStudentCorrection(attendanceRecord, 'status')
                      }
                    }}
                    aria-pressed={!isAbsent}
                    aria-label={`Mark ${student.name} as ${isAbsent ? 'Present' : 'Absent'}. Currently ${isAbsent ? 'Absent' : 'Present'}`}
                    className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold transition-colors duration-150 flex-shrink-0 select-none cursor-pointer ${
                      isAbsent
                        ? 'bg-danger/10 text-danger hover:bg-danger/20'
                        : 'bg-success/10 text-success hover:bg-success/20'
                    }`}
                  >
                    <span key={isAbsent ? 'absent' : 'present'} className="attendance-status-icon">
                      {isAbsent ? '✗' : '✓'}
                    </span>
                  </button>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-foreground">{student.name}</p>
                    <p className="text-xs text-muted-foreground font-mono tabular-nums">{student.roll_number}</p>
                    {/* Show who marked/modified this record */}
                    {submitted && attendanceRecord && (
                      <div className="mt-1 space-y-0.5">
                        <p className="text-[10px] text-muted-foreground">
                          Marked by <span className="font-medium text-foreground/70">{profileNames.get(attendanceRecord.marked_by) || 'Faculty'}</span>
                          {attendanceRecord.marked_at && (
                            <span> · {new Date(attendanceRecord.marked_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                          )}
                        </p>
                        {attendanceRecord.last_modified_by && (
                          <p className="text-[10px] text-amber-700 dark:text-amber-300">
                            Last edited by <span className="font-medium">{profileNames.get(attendanceRecord.last_modified_by) || 'Faculty'}</span>
                            {attendanceRecord.last_modified_at && (
                              <span> · {new Date(attendanceRecord.last_modified_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                            )}
                          </p>
                        )}
                      </div>
                    )}

                    {/* Prominent Remark Callout Box (Shown to every admin and instructor) */}
                    {submitted && attendanceRecord?.remark && (
                      <div className="mt-2.5 p-2.5 rounded-lg bg-surface-cream-strong/75 border border-hairline max-w-xl">
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="flex items-center gap-1.5 text-[11px] font-semibold text-ink">
                            <span className="text-xs">💬</span> Remark
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              openStudentCorrection(attendanceRecord, 'remark')
                            }}
                            className="text-[11px] text-[#0066cc] hover:underline font-medium cursor-pointer"
                          >
                            Edit remark
                          </button>
                        </div>
                        <p className="text-xs text-ink font-medium italic leading-relaxed whitespace-pre-wrap break-words text-pretty">
                          &ldquo;{attendanceRecord.remark}&rdquo;
                        </p>
                        <div className="flex items-center gap-2 mt-1 text-[10px] text-muted flex-wrap">
                          <span>
                            By{' '}
                            <span className="font-medium text-ink">
                              {profileNames.get(attendanceRecord.last_modified_by || attendanceRecord.marked_by) || 'Faculty/Admin'}
                            </span>
                          </span>
                          {profileInfo.get(attendanceRecord.last_modified_by || attendanceRecord.marked_by)?.role && (
                            <span className="badge badge-pill text-[9px] py-0 px-1.5 bg-surface-soft text-ink capitalize font-mono">
                              {profileInfo.get(attendanceRecord.last_modified_by || attendanceRecord.marked_by)?.role}
                            </span>
                          )}
                          <span>·</span>
                          <span>
                            {attendanceRecord.last_modified_at
                              ? new Date(attendanceRecord.last_modified_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                              : attendanceRecord.marked_at
                              ? new Date(attendanceRecord.marked_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                              : ''}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3 self-end sm:self-center flex-shrink-0">
                  {wasModified && (
                    <span className="text-[10px] text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300 px-2 py-0.5 rounded-full font-medium">
                      Edited
                    </span>
                  )}
                  
                  <span className={`badge ${isAbsent ? 'badge-absent' : 'badge-present'}`}>
                    {isAbsent ? 'Absent' : 'Present'}
                  </span>

                  {/* Add Remark button if student does not have a remark yet */}
                  {submitted && attendanceRecord && !attendanceRecord.remark && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        openStudentCorrection(attendanceRecord, 'remark')
                      }}
                      className="btn btn-secondary btn-sm text-xs py-1 px-2.5 flex items-center gap-1 text-muted hover:text-ink border-dashed"
                      title="Add a remark for this student"
                      aria-label={`Add a remark for ${student.name}`}
                    >
                      <span className="text-xs">💬</span>
                      <span>+ Remark</span>
                    </button>
                  )}

                  {/* Individual edit and history controls with proper clearance */}
                  {submitted && attendanceRecord && (
                    <div className="flex items-center gap-1.5 ms-1">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          openStudentCorrection(attendanceRecord, 'status')
                        }}
                        className="btn btn-ghost btn-sm btn-icon text-foreground hover:bg-muted p-2"
                        title="Edit this student's attendance & reason"
                        aria-label={`Edit attendance for ${student.name}`}
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10" />
                        </svg>
                      </button>

                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          viewHistory(attendanceRecord.id, student.name)
                        }}
                        className="btn btn-ghost btn-sm btn-icon text-muted-foreground hover:text-foreground p-2"
                        title="View student audit history"
                        aria-label={`View audit history for ${student.name}`}
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {filteredStudents.length === 0 && (
        <div className="card p-8 sm:p-12 text-center border-dashed border-hairline my-4">
          <div className="w-12 h-12 rounded-full mx-auto mb-3 flex items-center justify-center bg-surface-soft text-muted">
            {attendanceFilter === 'absent' ? (
              <svg className="w-6 h-6 text-success" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            ) : attendanceFilter === 'present' ? (
              <svg className="w-6 h-6 text-danger" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
            ) : attendanceFilter === 'remarks' ? (
              <span className="text-2xl">💬</span>
            ) : (
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
              </svg>
            )}
          </div>
          <h3 className="text-base font-semibold text-ink">
            {searchQuery
              ? 'No matching students'
              : attendanceFilter === 'absent'
              ? 'No absent students'
              : attendanceFilter === 'present'
              ? 'No present students'
              : attendanceFilter === 'remarks'
              ? 'No remarks recorded for this period'
              : 'No active students in this class'}
          </h3>
          <p className="text-xs text-muted mt-1 max-w-sm mx-auto">
            {searchQuery
              ? `No students found matching "${searchQuery}" in ${attendanceFilter === 'all' ? 'this class' : attendanceFilter + ' list'}.`
              : attendanceFilter === 'absent'
              ? 'All students are marked present for this session (100% attendance).'
              : attendanceFilter === 'present'
              ? 'All students are currently marked absent for this session.'
              : attendanceFilter === 'remarks'
              ? 'No instructors or admins have added remarks for any students in this period yet.'
              : 'There are no active students in this class.'}
          </p>
          {(searchQuery || attendanceFilter !== 'all') && (
            <div className="mt-4 flex items-center justify-center gap-2">
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="btn btn-secondary btn-sm"
                >
                  Clear search
                </button>
              )}
              {attendanceFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setAttendanceFilter('all')}
                  className="btn btn-secondary btn-sm"
                >
                  Show all students
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Individual Student Edit Modal */}
      <Modal
        isOpen={!!studentEditModal}
        onClose={() => setStudentEditModal(null)}
        title={`Student Attendance & Remark — ${studentEditModal?.record.students.name || ''}`}
      >
        {studentEditModal && (
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-muted/40 border border-border text-sm flex items-center justify-between">
              <div>
                <p className="font-semibold text-foreground">{studentEditModal.record.students.name}</p>
                <p className="text-xs text-muted-foreground font-mono">{studentEditModal.record.students.roll_number}</p>
              </div>
              <div className="text-end text-xs">
                <p className="text-muted-foreground">Current Status</p>
                <span className={`badge mt-1 ${studentEditModal.record.status === 'Present' ? 'badge-present' : 'badge-absent'}`}>
                  {studentEditModal.record.status}
                </span>
              </div>
            </div>

            <div>
              <label className="label font-medium mb-1.5 block">Attendance Status</label>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setStudentEditModal({ ...studentEditModal, targetStatus: 'Present' })}
                  aria-pressed={studentEditModal.targetStatus === 'Present'}
                  className={`p-3 rounded-lg border flex items-center justify-center gap-2 transition-colors duration-150 ease-out font-semibold ${
                    studentEditModal.targetStatus === 'Present'
                      ? 'bg-success/20 border-success text-success ring-2 ring-success/30'
                      : 'bg-muted/30 border-border text-muted-foreground hover:bg-muted'
                  }`}
                >
                  <span className="text-base">✓</span> Present
                </button>
                <button
                  type="button"
                  onClick={() => setStudentEditModal({ ...studentEditModal, targetStatus: 'Absent' })}
                  aria-pressed={studentEditModal.targetStatus === 'Absent'}
                  className={`p-3 rounded-lg border flex items-center justify-center gap-2 transition-colors duration-150 ease-out font-semibold ${
                    studentEditModal.targetStatus === 'Absent'
                      ? 'bg-danger/20 border-danger text-danger ring-2 ring-danger/30'
                      : 'bg-muted/30 border-border text-muted-foreground hover:bg-muted'
                  }`}
                >
                  <span className="text-base">✗</span> Absent
                </button>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="student-remark-input" className="label font-medium block">Reason or Remark</label>
                <span className="text-[11px] text-muted">Visible to all admins & instructors</span>
              </div>
              <textarea
                id="student-remark-input"
                value={studentEditModal.remark}
                onChange={(e) => setStudentEditModal({ ...studentEditModal, remark: e.target.value })}
                placeholder="e.g. Medical leave approved, Late arrival, On-duty college event, Marked absent by mistake"
                className="input min-h-[90px] w-full text-base sm:text-sm"
                rows={3}
              />
              {/* Quick suggestion chips */}
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-muted">Quick add:</span>
                {['Medical leave', 'Late arrival', 'On-duty / Event', 'Approved absence', 'Present with permission'].map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => setStudentEditModal({
                      ...studentEditModal,
                      remark: studentEditModal.remark ? `${studentEditModal.remark} · ${chip}` : chip,
                    })}
                    className="text-[11px] px-2 py-0.5 rounded-full bg-surface-soft border border-hairline text-body hover:bg-surface-cream-strong transition-colors cursor-pointer"
                  >
                    + {chip}
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground mt-2 max-w-prose text-pretty">
                This remark will sync in real-time and be permanently recorded in the audit trail visible across the entire faculty.
              </p>
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setStudentEditModal(null)}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveSingleCorrection}
                disabled={isPending}
                className="btn btn-primary"
              >
                {isPending ? 'Saving…' : 'Save & Sync'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Student History Modal */}
      <Modal
        isOpen={!!historyModal}
        onClose={() => setHistoryModal(null)}
        title={`Audit history — ${historyModal?.studentName || ''}`}
      >
        {historyLoading ? (
          <div className="space-y-2">
            {[...Array(3)].map((_, i) => <div key={i} className="skeleton h-12 w-full" />)}
          </div>
        ) : history.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4 text-center">No modification history recorded yet.</p>
        ) : (
          <div className="space-y-3">
            {history.map((entry) => (
              <div key={entry.id} className="flex items-start gap-3 p-3 rounded-lg bg-muted/50">
                <div className="w-2 h-2 rounded-full bg-primary mt-2 flex-shrink-0" />
                <div className="flex-1">
                  <div className="flex items-center gap-2 text-sm">
                    {entry.previous_status ? (
                      <>
                        <span className={`badge ${entry.previous_status === 'Present' ? 'badge-present' : 'badge-absent'}`}>
                          {entry.previous_status}
                        </span>
                        <span className="text-muted-foreground">→</span>
                      </>
                    ) : null}
                    <span className={`badge ${entry.new_status === 'Present' ? 'badge-present' : 'badge-absent'}`}>
                      {entry.new_status}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    Changed by {entry.profiles?.full_name || 'Admin'} · {new Date(entry.changed_at).toLocaleString()}
                  </p>
                  {entry.remark && (
                    <p className="text-xs text-foreground mt-1 italic">&quot;{entry.remark}&quot;</p>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* Period-Level Audit Trail Modal */}
      <Modal
        isOpen={periodAuditOpen}
        onClose={() => setPeriodAuditOpen(false)}
        title={`Period Audit Trail — ${period?.classes?.class_name || ''} · ${period?.date || ''}`}
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between pb-2 border-b border-hairline">
            <p className="text-xs text-muted">
              Chronological log of all attendance marks and remarks for this period
            </p>
            <button
              onClick={loadPeriodAuditTrail}
              disabled={periodAuditLoading}
              className="text-xs text-[#0066cc] hover:underline font-medium cursor-pointer"
            >
              Refresh
            </button>
          </div>

          {periodAuditLoading ? (
            <div className="space-y-2.5">
              {[...Array(4)].map((_, i) => (
                <div key={i} className="skeleton h-16 w-full rounded-lg" />
              ))}
            </div>
          ) : periodAuditLogs.length === 0 ? (
            <div className="text-center py-8">
              <p className="text-sm text-muted">No audit trail entries logged for this period yet.</p>
            </div>
          ) : (
            <div className="space-y-3 max-h-[60vh] overflow-y-auto pe-1">
              {periodAuditLogs.map((log: any) => (
                <div key={log.id} className="p-3.5 rounded-lg border border-hairline bg-surface-card space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-semibold text-sm text-ink">{log.student?.name || 'Student'}</p>
                      <p className="text-[11px] font-mono text-muted">{log.student?.roll_number}</p>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs">
                      {log.previous_status && log.previous_status !== log.new_status ? (
                        <>
                          <span className={`badge ${log.previous_status === 'Present' ? 'badge-present' : 'badge-absent'}`}>
                            {log.previous_status}
                          </span>
                          <span className="text-muted text-[10px]">→</span>
                        </>
                      ) : null}
                      <span className={`badge ${log.new_status === 'Present' ? 'badge-present' : 'badge-absent'}`}>
                        {log.new_status}
                      </span>
                    </div>
                  </div>

                  {log.remark && (
                    <div className="p-2 rounded bg-surface-cream-strong/70 border border-hairline/60">
                      <p className="text-xs text-ink font-medium italic">&ldquo;{log.remark}&rdquo;</p>
                    </div>
                  )}

                  <div className="flex items-center justify-between text-[11px] text-muted pt-1 border-t border-hairline/40">
                    <span className="flex items-center gap-1.5">
                      <span>Logged by {log.changedByProfile?.full_name || 'Staff'}</span>
                      {log.changedByProfile?.role && (
                        <span className="badge badge-pill text-[9px] py-0 px-1.5 bg-surface-soft text-ink capitalize font-mono">
                          {log.changedByProfile.role}
                        </span>
                      )}
                    </span>
                    <span>{new Date(log.changed_at).toLocaleString()}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      {/* Fortune Wheel — full-screen overlay */}
      {wheelOpen && (
        <FortuneWheel
          periodId={periodId}
          presentStudents={wheelPool}
          weights={wheelWeights}
          onClose={() => setWheelOpen(false)}
        />
      )}
    </div>
  )
}
