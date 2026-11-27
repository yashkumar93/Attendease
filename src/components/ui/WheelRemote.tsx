'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import type { FairnessMode } from '@/lib/wheel/algorithm'
import {
  FAIRNESS_MODES,
  OUTCOME_OPTIONS,
  syncChannelName,
  type WheelRemoteCommand,
  type WheelRemoteState,
} from '@/lib/wheel/remoteTypes'

interface WheelRemoteProps {
  periodId: number
  userId: string
  initialLabel?: string
  onClose?: () => void
  onSwitchToProjector?: () => void
}

const DEFAULT_STATE: WheelRemoteState = {
  phase: 'idle',
  activeCount: 0,
  spinCount: 0,
  lastSpinNo: 0,
  lastWinner: null,
  winnerColor: null,
  winnerTag: null,
  showWinnerPopup: false,
  fairnessMode: 'smart',
  spinDuration: 4500,
  soundOn: true,
  saving: false,
}

export function WheelRemote({
  periodId,
  userId,
  initialLabel,
  onClose,
  onSwitchToProjector,
}: WheelRemoteProps) {
  const router = useRouter()
  const [instanceId] = useState(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`
  )
  const [channelReady, setChannelReady] = useState(false)
  const [projectorOnline, setProjectorOnline] = useState(false)
  const [sessionEnded, setSessionEnded] = useState(false)
  const [state, setState] = useState<WheelRemoteState>(() => ({
    ...DEFAULT_STATE,
    periodLabel: initialLabel,
  }))
  const [tab, setTab] = useState<'controls' | 'settings'>('controls')
  const [confirmEnd, setConfirmEnd] = useState(false)

  const channelRef = useRef<ReturnType<ReturnType<typeof createClient>['channel']> | null>(null)
  const durationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const style = document.createElement('style')
    style.id = 'fwr-global-override'
    style.textContent = `
      .chat-fab, .chat-backdrop { display: none !important; }
    `
    document.head.appendChild(style)
    return () => {
      document.getElementById('fwr-global-override')?.remove()
    }
  }, [])

  useEffect(() => {
    const supabase = createClient()
    const channel = supabase.channel(syncChannelName(userId, periodId), {
      config: {
        broadcast: { self: false },
        presence: { key: instanceId },
      },
    })
    channelRef.current = channel

    const checkProjector = () => {
      const presence = channel.presenceState() as Record<string, Record<string, unknown>[]>
      const hasProjector = Object.values(presence).some((entries) =>
        entries.some((entry) => entry.role === 'projector')
      )
      setProjectorOnline(hasProjector)
      if (hasProjector) {
        setSessionEnded(false)
        channel
          .send({ type: 'broadcast', event: 'hello', payload: { from: instanceId } })
          .catch(() => {})
      }
    }

    channel
      .on('presence', { event: 'sync' }, checkProjector)
      .on('broadcast', { event: 'state' }, ({ payload }: { payload: unknown }) => {
        if (!payload) return
        setState((prev) => ({
          ...(payload as WheelRemoteState),
          periodLabel: (payload as WheelRemoteState).periodLabel ?? prev.periodLabel,
        }))
        setProjectorOnline(true)
        setSessionEnded(false)
      })
      .on('broadcast', { event: 'ended' }, () => {
        setSessionEnded(true)
        setProjectorOnline(false)
        setConfirmEnd(false)
      })
      .subscribe(async (status: string) => {
        if (status === 'SUBSCRIBED') {
          setChannelReady(true)
          await channel.track({ role: 'remote', id: instanceId }).catch(() => {})
          checkProjector()
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          setChannelReady(false)
        }
      })

    return () => {
      if (durationTimerRef.current) clearTimeout(durationTimerRef.current)
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
      channelRef.current = null
      supabase.removeChannel(channel)
    }
  }, [instanceId, periodId, userId])

  const sendCmd = useCallback((cmd: WheelRemoteCommand) => {
    const ch = channelRef.current
    if (!ch) return
    ch.send({ type: 'broadcast', event: 'cmd', payload: cmd }).catch(() => {})
  }, [])

  const handleModeChange = (mode: FairnessMode) => {
    setState((prev) => ({ ...prev, fairnessMode: mode }))
    sendCmd({ action: 'set_mode', mode })
  }

  const handleDurationChange = (duration: number) => {
    setState((prev) => ({ ...prev, spinDuration: duration }))
    if (durationTimerRef.current) clearTimeout(durationTimerRef.current)
    durationTimerRef.current = setTimeout(() => {
      sendCmd({ action: 'set_duration', duration })
    }, 60)
  }

  const handleSoundToggle = () => {
    const next = !state.soundOn
    setState((prev) => ({ ...prev, soundOn: next }))
    sendCmd({ action: 'set_sound', soundOn: next })
  }

  const handleOutcome = (tag: string) => {
    const next = state.winnerTag === tag ? null : tag
    setState((prev) => ({ ...prev, winnerTag: next }))
    sendCmd({ action: 'outcome', tag })
  }

  const handleEndSessionTap = () => {
    if (!confirmEnd) {
      setConfirmEnd(true)
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = setTimeout(() => setConfirmEnd(false), 3500)
      return
    }
    setConfirmEnd(false)
    sendCmd({ action: 'close_wheel' })
  }

  const activeModeObj = FAIRNESS_MODES.find((m) => m.mode === state.fairnessMode) ?? FAIRNESS_MODES[0]
  const canSpin = projectorOnline && state.activeCount >= 2 && state.phase !== 'spinning' && !state.saving

  return (
    <div className="fwr-root" role="region" aria-label="Fortune Wheel Phone Remote">
      <style>{REMOTE_CSS}</style>

      {/* Top status bar */}
      <header className="fwr-bar">
        <div className="fwr-status">
          <span
            className="fwr-dot"
            data-live={projectorOnline ? '1' : '0'}
          />
          <span className="fwr-status-text">
            {sessionEnded
              ? 'Session saved & closed'
              : projectorOnline
              ? 'Projector connected'
              : channelReady
              ? 'Waiting for projector…'
              : 'Connecting…'}
          </span>
        </div>

        <div className="fwr-bar-actions">
          {onSwitchToProjector && (
            <button type="button" className="fwr-pill-btn" onClick={onSwitchToProjector}>
              Wheel view
            </button>
          )}
          <button
            type="button"
            className="fwr-icon-btn"
            onClick={() => (onClose ? onClose() : router.push('/dashboard/wheel-history'))}
            aria-label="Close remote"
          >
            <svg width="16" height="16" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </header>

      <main className="fwr-main">
        {/* Session heading */}
        <div className="fwr-head">
          <p className="fwr-eyebrow">Phone Remote</p>
          <h1 className="fwr-title">{state.periodLabel || initialLabel || `Period #${periodId}`}</h1>
          {projectorOnline && (
            <p className="fwr-meta">
              {state.activeCount} {state.activeCount === 1 ? 'student' : 'students'} · {state.spinCount}{' '}
              {state.spinCount === 1 ? 'spin' : 'spins'}
            </p>
          )}
        </div>

        {/* Waiting / ended states */}
        {!projectorOnline ? (
          <div className="fwr-wait-card">
            <div className="fwr-wait-badge">{sessionEnded ? '✓' : '📺'}</div>
            <h2 className="fwr-wait-title">
              {sessionEnded ? 'Session ended & saved' : 'No active wheel on projector'}
            </h2>
            <p className="fwr-wait-desc">
              {sessionEnded
                ? 'All spins from this session have been saved to Wheel History. Open the wheel again on the projector whenever you want to spin.'
                : 'Open this same attendance period on the projector using the same account and click "Spin the Wheel". Your remote will pair automatically.'}
            </p>
          </div>
        ) : (
          <>
            {/* Mode tabs: Controls vs Modify */}
            <div className="fwr-tabs" role="tablist" aria-label="Remote views">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'controls'}
                className="fwr-tab"
                onClick={() => setTab('controls')}
              >
                Controls
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'settings'}
                className="fwr-tab"
                onClick={() => setTab('settings')}
              >
                Modify wheel
              </button>
            </div>

            {tab === 'controls' ? (
              <div className="fwr-controls">
                {/* Spinning state */}
                {state.phase === 'spinning' && (
                  <div className="fwr-spinning-card">
                    <div className="fwr-spinner" aria-hidden="true" />
                    <p className="fwr-spinning-title">Spinning on projector…</p>
                    <p className="fwr-spinning-sub">The picked student will appear here when the wheel stops.</p>
                    <button
                      type="button"
                      className="fwr-btn-secondary fwr-full"
                      onClick={() => sendCmd({ action: 'skip' })}
                    >
                      Skip animation
                    </button>
                  </div>
                )}

                {/* Result card: winner + outcome tags + Spin again + Undo */}
                {state.phase === 'result' && state.lastWinner && (
                  <div className="fwr-winner-card">
                    <div className="fwr-winner-top">
                      <span className="fwr-spin-num">Spin {state.lastSpinNo}</span>
                      <button
                        type="button"
                        className="fwr-link"
                        onClick={() =>
                          sendCmd({ action: state.showWinnerPopup ? 'dismiss' : 'show_result' })
                        }
                      >
                        {state.showWinnerPopup ? 'Hide popup on projector' : 'Show popup on projector'}
                      </button>
                    </div>

                    <div className="fwr-roll-row">
                      <span
                        className="fwr-swatch"
                        style={{ background: state.winnerColor || '#0066cc' }}
                      />
                      <span className="fwr-roll">{state.lastWinner.roll_number}</span>
                    </div>
                    <p className="fwr-winner-name">{state.lastWinner.name}</p>

                    <p className="fwr-section-label">Outcome</p>
                    <div className="fwr-outcomes">
                      {OUTCOME_OPTIONS.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          className="fwr-outcome-btn"
                          aria-pressed={state.winnerTag === tag}
                          onClick={() => handleOutcome(tag)}
                        >
                          {tag}
                        </button>
                      ))}
                    </div>

                    <div className="fwr-result-actions">
                      <button
                        type="button"
                        className="fwr-btn-primary"
                        onClick={() => sendCmd({ action: 'spin' })}
                        disabled={!canSpin}
                      >
                        Spin again
                      </button>
                      <button
                        type="button"
                        className="fwr-btn-undo"
                        onClick={() => sendCmd({ action: 'undo' })}
                      >
                        Undo
                      </button>
                    </div>
                  </div>
                )}

                {/* Idle state: large primary Spin CTA */}
                {state.phase === 'idle' && (
                  <div className="fwr-idle-card">
                    <button
                      type="button"
                      className="fwr-spin-big"
                      onClick={() => sendCmd({ action: 'spin' })}
                      disabled={!canSpin}
                    >
                      {state.activeCount < 2 ? 'Need 2+ present students' : 'Spin wheel'}
                    </button>
                    <p className="fwr-idle-hint">Spins live on your projector screen</p>
                  </div>
                )}

                {/* Quick summary bar for current modifications */}
                <button
                  type="button"
                  className="fwr-summary-strip"
                  onClick={() => setTab('settings')}
                >
                  <span>
                    {activeModeObj.label} · {(state.spinDuration / 1000).toFixed(1)} s ·{' '}
                    {state.soundOn ? 'Sound on' : 'Sound off'}
                  </span>
                  <span className="fwr-summary-edit">Modify</span>
                </button>
              </div>
            ) : (
              /* Modify wheel settings synced live to projector */
              <div className="fwr-settings-card">
                <div className="fwr-setting-block">
                  <p className="fwr-setting-label">Selection mode</p>
                  <div className="fwr-seg" role="radiogroup" aria-label="Selection mode">
                    {FAIRNESS_MODES.map((m) => (
                      <button
                        key={m.mode}
                        type="button"
                        role="radio"
                        aria-checked={state.fairnessMode === m.mode}
                        onClick={() => handleModeChange(m.mode)}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <p className="fwr-setting-help">{activeModeObj.help}</p>
                </div>

                <div className="fwr-divider" />

                <div className="fwr-setting-block">
                  <div className="fwr-row">
                    <p className="fwr-setting-label">Spin length</p>
                    <span className="fwr-setting-val">{(state.spinDuration / 1000).toFixed(1)} s</span>
                  </div>
                  <input
                    type="range"
                    className="fwr-range"
                    min={3000}
                    max={10000}
                    step={500}
                    value={state.spinDuration}
                    onChange={(e) => handleDurationChange(Number(e.target.value))}
                    aria-label="Spin length in seconds"
                  />
                </div>

                <div className="fwr-divider" />

                <div className="fwr-row fwr-setting-block">
                  <p className="fwr-setting-label">Projector sound</p>
                  <button
                    type="button"
                    className="fwr-switch"
                    role="switch"
                    aria-checked={state.soundOn}
                    aria-label="Projector sound"
                    onClick={handleSoundToggle}
                  />
                </div>

                <div className="fwr-divider" />

                <button
                  type="button"
                  className="fwr-end-btn"
                  data-confirm={confirmEnd ? '1' : '0'}
                  onClick={handleEndSessionTap}
                  disabled={state.saving}
                >
                  {state.saving
                    ? 'Saving session…'
                    : confirmEnd
                    ? 'Tap again to save & close projector wheel'
                    : 'Save & close projector wheel'}
                </button>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  )
}

const REMOTE_CSS = `
.fwr-root{position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;overflow-y:auto;
  background:radial-gradient(ellipse 90% 60% at 50% 0%,#232328 0%,#111114 55%,#0a0a0b 100%);
  color:#f5f5f7;font-family:Inter,-apple-system,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.fwr-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;
  border-bottom:1px solid rgba(255,255,255,.08);background:rgba(10,10,11,.75);backdrop-filter:blur(10px)}
.fwr-status{display:flex;align-items:center;gap:8px;min-width:0}
.fwr-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;background:#f59e0b}
.fwr-dot[data-live="1"]{background:#30d158;box-shadow:0 0 8px rgba(48,209,88,.6)}
.fwr-status-text{font-size:13px;font-weight:500;color:rgba(255,255,255,.86);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fwr-bar-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}
.fwr-pill-btn{height:30px;padding:0 12px;border-radius:9999px;font-size:12px;font-weight:500;
  color:rgba(255,255,255,.85);background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.12)}
.fwr-icon-btn{width:32px;height:32px;display:grid;place-items:center;border-radius:8px;color:rgba(255,255,255,.7);
  background:rgba(255,255,255,.06)}

.fwr-main{width:100%;max-width:460px;margin:0 auto;padding:22px 18px 34px;flex:1;display:flex;flex-direction:column;gap:18px}
.fwr-eyebrow{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:#2997ff}
.fwr-title{margin-top:4px;font-size:22px;font-weight:700;letter-spacing:-.02em;color:#fff}
.fwr-meta{margin-top:4px;font-size:13px;color:rgba(255,255,255,.55)}

.fwr-wait-card{margin-top:8px;padding:28px 22px;border-radius:18px;background:#1c1c1e;border:1px solid rgba(255,255,255,.08);text-align:center}
.fwr-wait-badge{width:48px;height:48px;margin:0 auto 14px;border-radius:14px;display:grid;place-items:center;
  background:rgba(255,255,255,.06);font-size:22px}
.fwr-wait-title{font-size:17px;font-weight:600;color:#fff}
.fwr-wait-desc{margin-top:8px;font-size:13px;line-height:1.55;color:rgba(255,255,255,.58)}

.fwr-tabs{display:grid;grid-template-columns:1fr 1fr;padding:3px;border-radius:11px;background:rgba(118,118,128,.22)}
.fwr-tab{height:36px;border-radius:8px;font-size:13px;font-weight:600;color:rgba(255,255,255,.68);transition:all .15s}
.fwr-tab[aria-selected="true"]{background:#3a3a3c;color:#fff;box-shadow:0 1px 4px rgba(0,0,0,.35)}

.fwr-controls{display:flex;flex-direction:column;gap:14px}
.fwr-idle-card{padding:32px 20px;border-radius:18px;background:#1c1c1e;border:1px solid rgba(255,255,255,.08);text-align:center}
.fwr-spin-big{width:100%;height:62px;border-radius:9999px;background:#0066cc;color:#fff;font-size:18px;font-weight:600;
  letter-spacing:-.01em;transition:background .15s,transform .1s}
.fwr-spin-big:active:not(:disabled){transform:scale(.98);background:#0071e3}
.fwr-spin-big:disabled{background:rgba(255,255,255,.1);color:rgba(255,255,255,.4)}
.fwr-idle-hint{margin-top:12px;font-size:12px;color:rgba(255,255,255,.45)}

.fwr-spinning-card{padding:30px 20px;border-radius:18px;background:#1c1c1e;border:1px solid rgba(255,255,255,.08);text-align:center}
.fwr-spinner{width:34px;height:34px;margin:0 auto 14px;border-radius:50%;border:3px solid rgba(255,255,255,.15);
  border-top-color:#2997ff;animation:fwr-rot .8s linear infinite}
.fwr-spinning-title{font-size:17px;font-weight:600;color:#fff}
.fwr-spinning-sub{margin:6px 0 20px;font-size:13px;color:rgba(255,255,255,.52)}
.fwr-btn-secondary{height:46px;padding:0 20px;border-radius:9999px;background:rgba(255,255,255,.1);color:#fff;font-size:14px;font-weight:600}
.fwr-full{width:100%}

.fwr-winner-card{padding:22px;border-radius:18px;background:#fff;color:#1d1d1f;box-shadow:0 20px 50px rgba(0,0,0,.4)}
.fwr-winner-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.fwr-spin-num{font-size:13px;font-weight:500;color:#6e6e73}
.fwr-link{font-size:12px;font-weight:500;color:#0066cc;background:none;padding:0}
.fwr-roll-row{display:flex;align-items:center;gap:12px;margin-top:10px}
.fwr-swatch{width:14px;height:14px;border-radius:4px;flex-shrink:0;box-shadow:inset 0 0 0 1px rgba(0,0,0,.12)}
.fwr-roll{font-size:48px;line-height:1;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.fwr-winner-name{margin-top:6px;font-size:19px;font-weight:500;color:#1d1d1f}

.fwr-section-label{margin:20px 0 8px;font-size:13px;font-weight:600;color:#1d1d1f}
.fwr-outcomes{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.fwr-outcome-btn{min-height:44px;padding:8px 12px;border-radius:12px;border:1px solid #d2d2d7;background:#fff;
  color:#1d1d1f;font-size:14px;font-weight:500;transition:all .15s}
.fwr-outcome-btn[aria-pressed="true"]{background:#1d1d1f;border-color:#1d1d1f;color:#fff;font-weight:600}

.fwr-result-actions{display:flex;gap:10px;margin-top:20px}
.fwr-btn-primary{flex:1;height:52px;border-radius:9999px;background:#0066cc;color:#fff;font-size:16px;font-weight:600}
.fwr-btn-primary:disabled{opacity:.45}
.fwr-btn-undo{height:52px;padding:0 20px;border-radius:9999px;background:#f5f5f7;color:#1d1d1f;font-size:15px;font-weight:500}

.fwr-summary-strip{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-radius:14px;
  background:#1c1c1e;border:1px solid rgba(255,255,255,.08);font-size:13px;color:rgba(255,255,255,.72)}
.fwr-summary-edit{color:#2997ff;font-weight:600}

.fwr-settings-card{padding:20px;border-radius:18px;background:#1c1c1e;border:1px solid rgba(255,255,255,.08)}
.fwr-setting-block{margin-top:2px}
.fwr-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.fwr-setting-label{font-size:14px;font-weight:600;color:rgba(255,255,255,.92)}
.fwr-setting-val{font-size:13px;color:rgba(255,255,255,.6);font-variant-numeric:tabular-nums}
.fwr-setting-help{margin-top:8px;font-size:12px;line-height:1.45;color:rgba(255,255,255,.48)}
.fwr-seg{display:grid;grid-template-columns:repeat(3,1fr);margin-top:10px;padding:2px;border-radius:9px;background:rgba(118,118,128,.24)}
.fwr-seg button{height:36px;border-radius:7px;font-size:12px;font-weight:500;color:rgba(255,255,255,.85)}
.fwr-seg button[aria-checked="true"]{background:#636366;color:#fff}
.fwr-range{width:100%;margin-top:12px;accent-color:#0071e3}
.fwr-divider{height:1px;margin:18px 0;background:rgba(255,255,255,.08)}
.fwr-switch{position:relative;width:51px;height:31px;flex-shrink:0;border-radius:9999px;background:rgba(120,120,128,.32);transition:background .2s}
.fwr-switch[aria-checked="true"]{background:#0071e3}
.fwr-switch::after{content:'';position:absolute;top:2px;left:2px;width:27px;height:27px;border-radius:50%;background:#fff;
  box-shadow:0 2px 4px rgba(0,0,0,.25);transition:transform .2s cubic-bezier(.2,.8,.2,1)}
.fwr-switch[aria-checked="true"]::after{transform:translateX(20px)}
.fwr-end-btn{width:100%;height:46px;border-radius:12px;font-size:14px;font-weight:600;
  color:#ff453a;background:rgba(255,69,58,.12);border:1px solid rgba(255,69,58,.25);transition:all .15s}
.fwr-end-btn[data-confirm="1"]{background:#ff453a;color:#fff;border-color:#ff453a}

@keyframes fwr-rot{to{transform:rotate(360deg)}}
`
