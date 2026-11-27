/* eslint-disable @typescript-eslint/no-explicit-any */
'use client'

import { useState, useEffect } from 'react'
import { getWheelHistory } from '@/app/actions/wheel'

export default function WheelHistoryPage() {
  const [history, setHistory] = useState<any[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    getWheelHistory({ limit: 200 }).then((data) => {
      setHistory(data)
      setLoading(false)
    })
  }, [])

  return (
    <div className="animate-fade-in">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-ink tracking-tight">Wheel History</h1>
        <p className="text-sm text-muted mt-1">All Fortune Wheel picks — visible to everyone on the portal</p>
      </div>

      {loading ? (
        <div className="space-y-3">
          {[...Array(6)].map((_, i) => <div key={i} className="skeleton h-16 rounded-xl" />)}
        </div>
      ) : history.length === 0 ? (
        <div className="card p-12 text-center border-dashed border-hairline">
          <span className="text-4xl mb-3 block">🎡</span>
          <h3 className="text-base font-semibold text-ink">No spins yet</h3>
          <p className="text-sm text-muted mt-1">Open the Fortune Wheel from an attendance page to start spinning.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {history.map((spin: any) => {
            const session = spin.wheel_sessions
            const student = spin.students
            return (
              <div key={spin.id} className="card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-4">
                  <div className="w-10 h-10 rounded-full bg-gradient-to-br from-yellow-400 to-orange-500 flex items-center justify-center text-white font-black text-sm flex-shrink-0">
                    #{spin.spin_no}
                  </div>
                  <div>
                    <p className="font-semibold text-ink">{student?.name ?? 'Unknown'}</p>
                    <p className="text-xs text-muted font-mono">{student?.roll_number}</p>
                    {spin.outcome_tag && (
                      <span className="inline-block mt-0.5 px-2 py-0.5 rounded-full text-[11px] bg-surface-soft border border-hairline text-muted font-medium">
                        {spin.outcome_tag}
                      </span>
                    )}
                  </div>
                </div>
                <div className="text-right">
                  <p className="text-xs text-muted font-mono">{session?.date}</p>
                  <p className="text-xs text-muted">
                    {session?.classes?.class_name}
                    {session?.subjects?.subject_name ? ` · ${session.subjects.subject_name}` : ''}
                  </p>
                  <p className="text-[11px] text-muted mt-0.5">
                    {new Date(spin.created_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
                    {session?.profiles?.full_name ? ` · ${session.profiles.full_name}` : ''}
                  </p>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
