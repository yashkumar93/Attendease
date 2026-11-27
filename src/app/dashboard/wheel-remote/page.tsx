'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { discoveryChannelName, type WheelDiscoveryMeta } from '@/lib/wheel/remoteTypes'
import { WheelRemote } from '@/components/ui/WheelRemote'

export default function WheelRemoteDiscoveryPage() {
  const router = useRouter()
  const [userId, setUserId] = useState<string | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [sessions, setSessions] = useState<WheelDiscoveryMeta[]>([])
  const [selectedPeriodId, setSelectedPeriodId] = useState<number | null>(null)

  useEffect(() => {
    const supabase = createClient()
    let active = true
    supabase.auth.getUser().then((res: { data: { user: { id: string } | null } }) => {
      if (!active) return
      const user = res.data?.user
      if (!user) {
        router.replace('/login')
        return
      }
      setUserId(user.id)
      setAuthChecked(true)
    })
    return () => {
      active = false
    }
  }, [router])

  useEffect(() => {
    if (!userId) return
    const supabase = createClient()
    const channel = supabase.channel(discoveryChannelName(userId))

    const syncSessions = () => {
      const stateMap = channel.presenceState() as Record<string, Record<string, unknown>[]>
      const byPeriod = new Map<number, WheelDiscoveryMeta>()
      for (const entries of Object.values(stateMap)) {
        for (const entry of entries) {
          const pid = Number(entry.periodId)
          if (!pid) continue
          if (!byPeriod.has(pid)) {
            byPeriod.set(pid, {
              periodId: pid,
              periodLabel: String(entry.periodLabel ?? `Period #${pid}`),
              startedAt: String(entry.startedAt ?? ''),
            })
          }
        }
      }
      const list = Array.from(byPeriod.values())
      setSessions(list)
      if (list.length === 1) {
        setSelectedPeriodId(list[0].periodId)
      }
    }

    channel
      .on('presence', { event: 'sync' }, syncSessions)
      .subscribe((status: string) => {
        if (status === 'SUBSCRIBED') syncSessions()
      })

    return () => {
      supabase.removeChannel(channel)
    }
  }, [userId])

  const activeSession =
    sessions.find((s) => s.periodId === selectedPeriodId) ?? (sessions.length === 1 ? sessions[0] : null)

  if (userId && activeSession) {
    return (
      <WheelRemote
        periodId={activeSession.periodId}
        userId={userId}
        initialLabel={activeSession.periodLabel}
        onClose={() => {
          if (sessions.length > 1) setSelectedPeriodId(null)
          else router.push('/dashboard/wheel-history')
        }}
      />
    )
  }

  return (
    <div className="animate-fade-in max-w-lg mx-auto py-8">
      <div className="mb-6 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-ink tracking-tight">Phone Remote</h1>
          <p className="text-sm text-muted mt-1">
            Control a live Fortune Wheel on your projector from this device
          </p>
        </div>
        <Link href="/dashboard/wheel-history" className="btn btn-secondary btn-sm">
          Back
        </Link>
      </div>

      {!authChecked ? (
        <div className="skeleton h-36 rounded-xl" />
      ) : sessions.length === 0 ? (
        <div className="card p-8 text-center">
          <div className="w-10 h-10 rounded-full bg-surface-soft border border-hairline mx-auto mb-3 flex items-center justify-center">
            <span className="w-2.5 h-2.5 rounded-full bg-accent-amber animate-pulse" />
          </div>
          <h2 className="text-base font-semibold text-ink">Waiting for an active wheel</h2>
          <p className="text-sm text-muted mt-1.5 leading-relaxed">
            Log in with this same account on your projector, open any submitted attendance period, and click{' '}
            <strong className="text-ink">Spin the Wheel</strong>. It will connect here automatically.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted px-1">
            Active projector sessions
          </p>
          {sessions.map((s) => (
            <button
              key={s.periodId}
              type="button"
              onClick={() => setSelectedPeriodId(s.periodId)}
              className="card w-full p-4 flex items-center justify-between text-left hover:bg-surface-soft/60 transition-colors"
            >
              <div>
                <p className="font-semibold text-ink">{s.periodLabel}</p>
                <p className="text-xs text-muted mt-0.5">Period #{s.periodId} · Live on projector</p>
              </div>
              <span className="btn btn-primary btn-sm">Connect</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
