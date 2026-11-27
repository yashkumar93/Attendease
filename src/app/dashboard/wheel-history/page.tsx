'use client'

import { useState, useEffect, useMemo } from 'react'
import Link from 'next/link'
import {
  getWheelSessions,
  getSessionSpins,
  type WheelSessionSummary,
  type WheelSessionSpinRow,
} from '@/app/actions/wheel'

const MODE_LABEL: Record<string, string> = {
  smart: 'Smart fair',
  random: 'Random',
  roundrobin: 'Round robin',
}

function formatDateHeading(dateStr: string): string {
  const parsed = new Date(`${dateStr}T00:00:00`)
  if (Number.isNaN(parsed.getTime())) return dateStr

  const today = new Date()
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const yest = new Date(today)
  yest.setDate(yest.getDate() - 1)
  const yestStr = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, '0')}-${String(yest.getDate()).padStart(2, '0')}`

  const pretty = parsed.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
  if (dateStr === todayStr) return `Today · ${pretty}`
  if (dateStr === yestStr) return `Yesterday · ${pretty}`
  return pretty
}

function formatTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
}

function formatSpinTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export default function WheelHistoryPage() {
  const [sessions, setSessions] = useState<WheelSessionSummary[]>([])
  const [loading, setLoading] = useState(true)

  // Expanded session IDs + lazy-loaded spin cache per session (fetched only when clicked)
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [spinsBySession, setSpinsBySession] = useState<Record<number, WheelSessionSpinRow[]>>({})
  const [loadingSessionId, setLoadingSessionId] = useState<number | null>(null)

  useEffect(() => {
    getWheelSessions(150)
      .then((data) => {
        setSessions(data)
        setLoading(false)
      })
      .catch(() => {
        setLoading(false)
      })
  }, [])

  // Group sessions date-wise (dates descending, sessions within a date sorted time-wise descending)
  const groupedByDate = useMemo(() => {
    const groups = new Map<string, WheelSessionSummary[]>()
    for (const s of sessions) {
      const key = s.date || s.created_at.slice(0, 10)
      const list = groups.get(key)
      if (list) list.push(s)
      else groups.set(key, [s])
    }
    return Array.from(groups.entries())
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([date, items]) => ({
        date,
        heading: formatDateHeading(date),
        sessions: [...items].sort((a, b) => b.created_at.localeCompare(a.created_at)),
      }))
  }, [sessions])

  const handleToggleSession = async (sessionId: number) => {
    if (expandedId === sessionId) {
      setExpandedId(null)
      return
    }
    setExpandedId(sessionId)

    // Only hit the DB on first click for this session
    if (spinsBySession[sessionId]) return

    setLoadingSessionId(sessionId)
    try {
      const spins = await getSessionSpins(sessionId)
      setSpinsBySession((prev) => ({ ...prev, [sessionId]: spins }))
    } finally {
      setLoadingSessionId((prev) => (prev === sessionId ? null : prev))
    }
  }

  return (
    <div className="animate-fade-in">
      <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-ink tracking-tight">Wheel History</h1>
          <p className="text-sm text-muted mt-1">
            Sessions grouped by date and time — select any session to view its spins
          </p>
        </div>
        <Link href="/dashboard/wheel-remote" className="btn btn-secondary btn-sm self-start sm:self-auto">
          Phone remote
        </Link>
      </div>

      {loading ? (
        <div className="space-y-3">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="skeleton h-20 rounded-xl" />
          ))}
        </div>
      ) : groupedByDate.length === 0 ? (
        <div className="card p-12 text-center border-dashed border-hairline">
          <h3 className="text-base font-semibold text-ink">No wheel sessions yet</h3>
          <p className="text-sm text-muted mt-1">
            Open the Fortune Wheel from an attendance page and close it when done to record a session.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {groupedByDate.map((group) => (
            <section key={group.date}>
              <div className="flex items-center justify-between mb-2.5 px-1">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
                  {group.heading}
                </h2>
                <span className="text-xs text-muted">
                  {group.sessions.length} {group.sessions.length === 1 ? 'session' : 'sessions'}
                </span>
              </div>

              <div className="space-y-2">
                {group.sessions.map((session) => {
                  const isOpen = expandedId === session.id
                  const isLoadingSpins = loadingSessionId === session.id
                  const spins = spinsBySession[session.id]

                  return (
                    <div key={session.id} className="card overflow-hidden">
                      <button
                        type="button"
                        onClick={() => handleToggleSession(session.id)}
                        aria-expanded={isOpen}
                        className="w-full p-4 flex items-center justify-between gap-4 text-left hover:bg-surface-soft/60 transition-colors"
                      >
                        <div className="flex items-center gap-4 min-w-0">
                          <div className="px-2.5 py-1.5 rounded-lg bg-surface-soft border border-hairline text-center flex-shrink-0 min-w-[74px]">
                            <p className="text-xs font-semibold text-ink tabular-nums">
                              {formatTime(session.created_at)}
                            </p>
                          </div>
                          <div className="min-w-0">
                            <p className="font-semibold text-ink truncate">
                              {session.class_name}
                              {session.subject_name ? ` · ${session.subject_name}` : ''}
                            </p>
                            <p className="text-xs text-muted mt-0.5 truncate">
                              {session.teacher_name ?? 'Staff'} ·{' '}
                              {MODE_LABEL[session.fairness_mode] ?? session.fairness_mode}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 flex-shrink-0">
                          <span className="badge badge-pill bg-surface-soft border border-hairline text-ink text-xs font-medium tabular-nums px-2.5 py-1">
                            {session.spin_count} {session.spin_count === 1 ? 'spin' : 'spins'}
                          </span>
                          <svg
                            className={`w-4 h-4 text-muted transition-transform duration-200 ${
                              isOpen ? 'rotate-180' : ''
                            }`}
                            fill="none"
                            viewBox="0 0 24 24"
                            strokeWidth={2}
                            stroke="currentColor"
                          >
                            <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                          </svg>
                        </div>
                      </button>

                      {isOpen && (
                        <div className="border-t border-hairline bg-surface-soft/40 px-4 py-3">
                          {isLoadingSpins ? (
                            <div className="space-y-2 py-1">
                              {[...Array(Math.min(3, Math.max(1, session.spin_count)))].map((_, i) => (
                                <div key={i} className="skeleton h-11 rounded-lg" />
                              ))}
                            </div>
                          ) : !spins || spins.length === 0 ? (
                            <p className="text-xs text-muted py-2">
                              No completed spins recorded in this session.
                            </p>
                          ) : (
                            <div className="divide-y divide-hairline">
                              {spins.map((spin) => (
                                <div
                                  key={spin.id}
                                  className="py-2.5 flex items-center justify-between gap-3 first:pt-1 last:pb-1"
                                >
                                  <div className="flex items-center gap-3 min-w-0">
                                    <span className="w-7 h-7 rounded-full bg-canvas border border-hairline flex items-center justify-center text-xs font-semibold text-ink tabular-nums flex-shrink-0">
                                      #{spin.spin_no}
                                    </span>
                                    <div className="min-w-0">
                                      <div className="flex items-center gap-2">
                                        <span className="font-mono text-xs font-semibold text-ink">
                                          {spin.roll_number}
                                        </span>
                                        <span className="text-sm font-medium text-ink truncate">
                                          {spin.student_name}
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-2.5 flex-shrink-0">
                                    {spin.outcome_tag && (
                                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-canvas border border-hairline text-ink font-medium">
                                        {spin.outcome_tag}
                                      </span>
                                    )}
                                    <span className="text-xs text-muted font-mono tabular-nums">
                                      {formatSpinTime(spin.created_at)}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
