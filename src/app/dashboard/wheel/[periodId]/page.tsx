'use client'
/**
 * Standalone fullscreen wheel page — launched directly from the browser extension
 * after attendance is submitted.  No sidebar, no nav; just the FortuneWheel.
 *
 * URL: /dashboard/wheel/{periodId}
 */

import { useState, useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { getWheelPool } from '@/app/actions/wheel'
import { FortuneWheel } from '@/components/ui/FortuneWheel'
import { ToastProvider, useToast } from '@/components/ui/ToastProvider'

// ── Supabase period row shape ───────────────────────────────────────────────

interface PeriodRow {
  period_number: number | null
  date: string
  classes: { class_name: string } | null
  subjects: { subject_name: string } | null
}

// ── Inner component (needs access to useToast) ─────────────────────────────

function WheelPageInner() {
  const params = useParams()
  const router = useRouter()
  const supabase = createClient()
  const { showToast } = useToast()

  // Derive once — if the URL param is bad we show error immediately (no effect needed)
  const rawId = params.periodId as string
  const periodId = parseInt(rawId, 10)
  const badId = Number.isNaN(periodId) || periodId <= 0

  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(badId ? 'error' : 'loading')
  const [errorMsg, setErrorMsg] = useState(badId ? 'Invalid period ID in the URL.' : '')
  const [pool, setPool] = useState<{ id: number; name: string; roll_number: string }[]>([])
  const [weights, setWeights] = useState<number[]>([])
  const [periodLabel, setPeriodLabel] = useState('')
  const [wheelOpen, setWheelOpen] = useState(false)

  useEffect(() => {
    // Skip fetch when the ID is already invalid
    if (badId) return

    async function load() {
      // 1. Auth guard — redirect to login if not signed in
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) {
        router.replace('/login')
        return
      }

      // 2. Fetch period label for display
      const { data: period } = await supabase
        .from('periods')
        .select('period_number, date, classes(class_name), subjects(subject_name)')
        .eq('id', periodId)
        .single()

      if (!period) {
        setErrorMsg('Period not found. Make sure attendance has been submitted first.')
        setPhase('error')
        return
      }

      const p = period as PeriodRow
      const className: string = p.classes?.class_name ?? 'Class'
      const subject: string | null = p.subjects?.subject_name ?? null
      const pNum: number | null = p.period_number ?? null
      const label = [
        pNum ? `Period ${pNum}` : null,
        className,
        subject,
      ].filter(Boolean).join(' · ')
      setPeriodLabel(label)

      // 3. Load the wheel pool (present students + fairness weights)
      const result = await getWheelPool(periodId)
      if ('error' in result) {
        setErrorMsg(result.error ?? 'Could not load present students.')
        setPhase('error')
        return
      }

      if (!result.pool || result.pool.length < 2) {
        setErrorMsg('At least 2 students must be present to spin the wheel.')
        setPhase('error')
        return
      }

      setPool(result.pool)
      setWeights(result.weights ?? [])
      setPhase('ready')
      // Auto-open wheel immediately — no button required
      setWheelOpen(true)
    }

    load().catch(() => {
      setErrorMsg('Unexpected error loading wheel data.')
      setPhase('error')
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodId])

  // ── Error / loading states ──────────────────────────────────────────────

  if (phase === 'loading') {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#f5f5f7]">
        <div className="text-center space-y-3">
          <div className="inline-block w-10 h-10 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
          <p className="text-sm text-muted">Loading wheel data…</p>
        </div>
      </div>
    )
  }

  if (phase === 'error') {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#f5f5f7] p-6">
        <div className="card p-8 text-center max-w-md w-full space-y-4">
          {/* Wheel icon */}
          <div className="flex justify-center">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="1.5">
              <circle cx="12" cy="12" r="10" />
              <path d="M12 8v4M12 16h.01" strokeLinecap="round" />
            </svg>
          </div>
          <h1 className="text-lg font-semibold text-ink">Wheel unavailable</h1>
          <p className="text-sm text-muted">{errorMsg}</p>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => router.push(`/dashboard/attendance/${periodId}`)}
          >
            ← Open Attendance Page
          </button>
        </div>
      </div>
    )
  }

  // ── Ready — wheel fills the entire screen ───────────────────────────────

  return (
    <div className="fixed inset-0 bg-[#0d0d0d] flex flex-col">
      {/* Minimal top bar — only shown when wheel is not open */}
      {!wheelOpen && (
        <div className="flex items-center justify-between px-5 py-3 bg-[#1a1a1a] border-b border-white/10">
          <div className="flex items-center gap-2">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#818cf8" strokeWidth="2">
              <circle cx="12" cy="12" r="10" />
              <path d="M12 2v10M12 12l6.5-6.5M12 12l6.5 6.5M12 12l-6.5 6.5M12 12l-6.5-6.5" strokeLinecap="round" />
            </svg>
            <span className="text-sm font-medium text-white/80 tracking-tight">{periodLabel}</span>
          </div>
          <button
            className="text-white/50 hover:text-white/80 text-sm transition"
            onClick={() => setWheelOpen(true)}
          >
            Open Wheel →
          </button>
        </div>
      )}

      {/* FortuneWheel — renders as fixed overlay inside this page */}
      {wheelOpen && (
        <FortuneWheel
          periodId={periodId}
          presentStudents={pool}
          weights={weights}
          onClose={() => {
            // After the session closes, go back to the attendance page
            showToast('Wheel session ended', 'info')
            router.push(`/dashboard/attendance/${periodId}`)
          }}
        />
      )}
    </div>
  )
}

// ── Root export: wraps with ToastProvider (since layout.tsx is bypassed) ──

export default function WheelStandalonePage() {
  return (
    <ToastProvider>
      <WheelPageInner />
    </ToastProvider>
  )
}
