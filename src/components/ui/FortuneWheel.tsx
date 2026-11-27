/* eslint-disable @typescript-eslint/no-explicit-any */
'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { performSpin, undoSpin, setSpinOutcome } from '@/app/actions/wheel'
import { useToast } from '@/components/ui/ToastProvider'

// ─── Vibrant palette — adjacent segments never share a colour ─────────────────
const PALETTE = [
  '#e63946', '#457b9d', '#2a9d8f', '#e9c46a', '#f4a261',
  '#6a4c93', '#06d6a0', '#118ab2', '#ff6b6b', '#4ecdc4',
  '#45b7d1', '#96ceb4', '#ffeaa7', '#dda0dd', '#98d8c8',
  '#f7797d', '#6c5ce7', '#00b894', '#fdcb6e', '#e17055',
]

// ─── Types ───────────────────────────────────────────────────────────────────
interface WheelStudent {
  id: number
  name: string
  roll_number: string
}

interface WheelProps {
  periodId: number
  presentStudents: WheelStudent[]
  weights: number[]
  onClose: () => void
}

type FairnessMode = 'smart' | 'random' | 'roundrobin'
type SpinPhase = 'idle' | 'spinning' | 'result'

const OUTCOME_TAGS = ['Answered ✓', 'Skipped ✗', 'Absent in room', 'Presented', 'Leading activity']

// ─── Easing ──────────────────────────────────────────────────────────────────
function easeOut(t: number): number {
  return 1 - Math.pow(1 - t, 4)
}

// ─── Colour shade helper ──────────────────────────────────────────────────────
function shadeColor(hex: string, pct: number): string {
  const num = parseInt(hex.replace('#', ''), 16)
  const r = Math.min(255, Math.max(0, (num >> 16) + pct))
  const g = Math.min(255, Math.max(0, ((num >> 8) & 0xff) + pct))
  const b = Math.min(255, Math.max(0, (num & 0xff) + pct))
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
}

// ─── Main Component ───────────────────────────────────────────────────────────
export function FortuneWheel({ periodId, presentStudents, weights: _weights, onClose }: WheelProps) {
  const { showToast } = useToast()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const particleCanvasRef = useRef<HTMLCanvasElement>(null)
  const animFrameRef = useRef<number>(0)
  const particleFrameRef = useRef<number>(0)
  const containerRef = useRef<HTMLDivElement>(null)

  // ── Panel collapse state ─────────────────────────────────────────────────────
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  const [rightCollapsed, setRightCollapsed] = useState(false)

  // ── Session state ────────────────────────────────────────────────────────────
  const [sessionId, setSessionId] = useState<number | null>(null)
  const [pool] = useState<WheelStudent[]>(presentStudents)
  const [hardExcluded, setHardExcluded] = useState<number[]>([])
  const [pickedList, setPickedList] = useState<{ student: WheelStudent; spinNo: number; tag?: string }[]>([])
  const [phase, setPhase] = useState<SpinPhase>('idle')

  // ── Settings ─────────────────────────────────────────────────────────────────
  const [fairnessMode, setFairnessMode] = useState<FairnessMode>('smart')
  const [soundOn, setSoundOn] = useState(true)
  const [showNames, setShowNames] = useState(true)
  const [spinDuration, setSpinDuration] = useState(6000)
  const [reducedMotion, setReducedMotion] = useState(false)
  const [showSettingsPanel, setShowSettingsPanel] = useState(false)

  // ── Spin / animation state ───────────────────────────────────────────────────
  const [currentAngle, setCurrentAngle] = useState(0)
  const currentAngleRef = useRef(0)  // avoid stale closure in animation
  const [winnerIdx, setWinnerIdx] = useState<number | null>(null)
  const [lastWinner, setLastWinner] = useState<WheelStudent | null>(null)
  const [lastSpinId, setLastSpinId] = useState<number | null>(null)
  const [lastSpinNo, setLastSpinNo] = useState(0)
  const [tickerAngle, setTickerAngle] = useState(0)
  const [idlePulse, setIdlePulse] = useState(1)
  const [marqueeLightOffset, setMarqueeLightOffset] = useState(0)

  // ── Winner popup ─────────────────────────────────────────────────────────────
  const [showWinnerPopup, setShowWinnerPopup] = useState(false)
  const [winnerPopupTag, setWinnerPopupTag] = useState<string | null>(null)

  // ── Fullscreen ───────────────────────────────────────────────────────────────
  const [fullscreen, setFullscreen] = useState(false)

  // ── Particles ────────────────────────────────────────────────────────────────
  const particlesRef = useRef<any[]>([])
  const audioCtxRef = useRef<AudioContext | null>(null)

  // Active pool excludes hard-removed students
  const activePool = pool.filter(s => !hardExcluded.includes(s.id))
  const canSpin = activePool.length >= 2 && phase === 'idle'

  // Keep ref in sync with state for animation closures
  useEffect(() => { currentAngleRef.current = currentAngle }, [currentAngle])

  // ── Reduced motion ───────────────────────────────────────────────────────────
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    setReducedMotion(mq.matches)
    const h = (e: MediaQueryListEvent) => setReducedMotion(e.matches)
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [])

  // ── Keyboard shortcuts ───────────────────────────────────────────────────────
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (showSettingsPanel && e.key === 'Escape') { setShowSettingsPanel(false); return }
      if (showWinnerPopup && e.key === 'Escape') { setShowWinnerPopup(false); return }
      if ((e.key === ' ' || e.key === 'Enter' || e.key === 'PageDown') && phase === 'idle' && !showSettingsPanel) {
        e.preventDefault()
        handleSpin()
      }
      if (e.key === 'f' || e.key === 'F') toggleFullscreen()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, activePool.length, showSettingsPanel, showWinnerPopup])

  // ── Fullscreen ───────────────────────────────────────────────────────────────
  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {})
      setFullscreen(true)
    } else {
      document.exitFullscreen().catch(() => {})
      setFullscreen(false)
    }
  }

  // ── Audio ─────────────────────────────────────────────────────────────────────
  const getAudioCtx = () => {
    if (!audioCtxRef.current)
      audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)()
    return audioCtxRef.current
  }

  const playTick = useCallback((freq = 440) => {
    if (!soundOn) return
    try {
      const ctx = getAudioCtx()
      const osc = ctx.createOscillator(); const gain = ctx.createGain()
      osc.connect(gain); gain.connect(ctx.destination)
      osc.frequency.value = freq; osc.type = 'triangle'
      gain.gain.setValueAtTime(0.15, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08)
      osc.start(ctx.currentTime); osc.stop(ctx.currentTime + 0.08)
    } catch { /* ignore */ }
  }, [soundOn])

  const playFanfare = useCallback(() => {
    if (!soundOn) return
    try {
      const ctx = getAudioCtx()
      ;[523, 659, 784, 1047].forEach((freq, i) => {
        const osc = ctx.createOscillator(); const gain = ctx.createGain()
        osc.connect(gain); gain.connect(ctx.destination)
        osc.frequency.value = freq; osc.type = 'sawtooth'
        const t = ctx.currentTime + i * 0.12
        gain.gain.setValueAtTime(0, t)
        gain.gain.linearRampToValueAtTime(0.2, t + 0.05)
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35)
        osc.start(t); osc.stop(t + 0.35)
      })
    } catch { /* ignore */ }
  }, [soundOn])

  // ── Idle breath + marquee lights ─────────────────────────────────────────────
  useEffect(() => {
    if (phase !== 'idle' || reducedMotion) return
    let frame: number; let t = 0
    const animate = () => {
      t += 0.02
      setIdlePulse(1 + Math.sin(t) * 0.015)
      setMarqueeLightOffset(prev => (prev + 1) % 60)
      frame = requestAnimationFrame(animate)
    }
    frame = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(frame)
  }, [phase, reducedMotion])

  // ── Confetti particles ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!showWinnerPopup || reducedMotion) return
    const canvas = particleCanvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const W = canvas.width, H = canvas.height
    const particles: any[] = []
    for (let i = 0; i < 180; i++) {
      particles.push({
        x: Math.random() < 0.5 ? Math.random() * 200 : W - Math.random() * 200,
        y: H * 0.65,
        vx: (Math.random() - 0.5) * 16,
        vy: -(Math.random() * 20 + 10),
        color: PALETTE[Math.floor(Math.random() * PALETTE.length)],
        size: Math.random() * 12 + 4,
        rotation: Math.random() * Math.PI * 2,
        rotationSpeed: (Math.random() - 0.5) * 0.4,
        gravity: 0.38,
        life: 1,
        decay: Math.random() * 0.007 + 0.003,
      })
    }
    particlesRef.current = particles
    const draw = () => {
      ctx.clearRect(0, 0, W, H)
      let alive = false
      for (const p of particlesRef.current) {
        if (p.life <= 0) continue
        alive = true
        p.x += p.vx; p.y += p.vy; p.vy += p.gravity
        p.rotation += p.rotationSpeed; p.life -= p.decay
        ctx.save(); ctx.globalAlpha = p.life
        ctx.translate(p.x, p.y); ctx.rotate(p.rotation)
        ctx.fillStyle = p.color
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.5)
        ctx.restore()
      }
      if (alive) particleFrameRef.current = requestAnimationFrame(draw)
      else ctx.clearRect(0, 0, W, H)
    }
    particleFrameRef.current = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(particleFrameRef.current)
  }, [showWinnerPopup, reducedMotion])

  // ── Draw wheel ───────────────────────────────────────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || activePool.length === 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    const size = canvas.clientWidth
    if (size === 0) return
    canvas.width = size * dpr
    canvas.height = size * dpr
    ctx.scale(dpr, dpr)

    const cx = size / 2, cy = size / 2
    const radius = (size / 2) * 0.88 * idlePulse
    const sliceAngle = (2 * Math.PI) / activePool.length

    ctx.clearRect(0, 0, size, size)

    // Rim shadow
    ctx.save()
    ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = 28
    ctx.beginPath(); ctx.arc(cx, cy, radius + 12, 0, Math.PI * 2)
    ctx.fillStyle = '#1a1a2e'; ctx.fill()
    ctx.restore()

    // Segments
    activePool.forEach((student, i) => {
      const startAngle = currentAngle + i * sliceAngle - Math.PI / 2
      const endAngle = startAngle + sliceAngle
      const color = PALETTE[i % PALETTE.length]

      ctx.beginPath(); ctx.moveTo(cx, cy)
      ctx.arc(cx, cy, radius, startAngle, endAngle); ctx.closePath()

      const midA = startAngle + sliceAngle / 2
      const grad = ctx.createLinearGradient(
        cx + Math.cos(midA) * radius * 0.3, cy + Math.sin(midA) * radius * 0.3,
        cx + Math.cos(midA) * radius,       cy + Math.sin(midA) * radius,
      )
      grad.addColorStop(0, color)
      grad.addColorStop(1, shadeColor(color, -20))
      ctx.fillStyle = grad; ctx.fill()
      ctx.strokeStyle = 'rgba(255,255,255,0.3)'; ctx.lineWidth = 1.5; ctx.stroke()

      // Label
      const labelAngle = startAngle + sliceAngle / 2
      const lx = cx + Math.cos(labelAngle) * radius * 0.68
      const ly = cy + Math.sin(labelAngle) * radius * 0.68
      ctx.save()
      ctx.translate(lx, ly); ctx.rotate(labelAngle + Math.PI / 2)
      const fs = activePool.length <= 20
        ? Math.max(11, Math.min(18, (radius * 0.28) / Math.sqrt(activePool.length)))
        : Math.max(8, Math.min(13, (radius * 0.22) / Math.sqrt(activePool.length)))
      ctx.font = `bold ${fs}px Inter,system-ui,sans-serif`
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 3
      if (showNames && activePool.length <= 30) {
        ctx.fillText(student.roll_number, 0, -fs * 0.6)
        ctx.font = `${Math.max(7, fs * 0.75)}px Inter,system-ui,sans-serif`
        ctx.fillText(student.name.split(' ')[0], 0, fs * 0.7)
      } else {
        ctx.fillText(student.roll_number, 0, 0)
      }
      ctx.restore()
    })

    // Glossy rim
    const rimGrad = ctx.createRadialGradient(cx, cy, radius * 0.88, cx, cy, radius + 16)
    rimGrad.addColorStop(0, 'rgba(30,30,60,0)'); rimGrad.addColorStop(0.5, 'rgba(30,30,70,0.85)')
    rimGrad.addColorStop(1, 'rgba(10,10,30,0.95)')
    ctx.beginPath(); ctx.arc(cx, cy, radius + 16, 0, Math.PI * 2)
    ctx.arc(cx, cy, radius * 0.89, 0, Math.PI * 2, true)
    ctx.fillStyle = rimGrad; ctx.fill()

    // Marquee lights
    for (let l = 0; l < 40; l++) {
      const lAngle = (l / 40) * Math.PI * 2 + (marqueeLightOffset / 60) * Math.PI * 2
      const lx2 = cx + Math.cos(lAngle) * (radius + 8)
      const ly2 = cy + Math.sin(lAngle) * (radius + 8)
      const on = l % 3 === Math.floor(marqueeLightOffset / 5) % 3
      ctx.beginPath(); ctx.arc(lx2, ly2, 4.5, 0, Math.PI * 2)
      ctx.fillStyle = on ? '#fffde7' : 'rgba(255,253,231,0.15)'
      ctx.shadowColor = on ? '#ffe082' : 'transparent'
      ctx.shadowBlur = on ? 10 : 0
      ctx.fill(); ctx.shadowBlur = 0
    }

    // Centre hub
    const hubGrad = ctx.createRadialGradient(cx - 4, cy - 4, 2, cx, cy, 30)
    hubGrad.addColorStop(0, '#fff'); hubGrad.addColorStop(0.4, '#e0e0e0'); hubGrad.addColorStop(1, '#888')
    ctx.beginPath(); ctx.arc(cx, cy, 30, 0, Math.PI * 2)
    ctx.fillStyle = hubGrad
    ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = 12; ctx.fill(); ctx.shadowBlur = 0
    ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 2; ctx.stroke()

    // Ticker / flapper
    ctx.save()
    ctx.translate(cx, cy - radius - 6); ctx.rotate(tickerAngle)
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-11, -24); ctx.lineTo(0, -35); ctx.lineTo(11, -24); ctx.closePath()
    ctx.fillStyle = '#ff4444'; ctx.shadowColor = 'rgba(0,0,0,0.4)'; ctx.shadowBlur = 8; ctx.fill()
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke(); ctx.restore()

    // Winner highlight (on canvas while popup is open)
    if (winnerIdx !== null && phase === 'result') {
      const wStart = currentAngle + winnerIdx * sliceAngle - Math.PI / 2
      const wEnd = wStart + sliceAngle
      ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fill()
      ctx.beginPath(); ctx.moveTo(cx, cy)
      ctx.arc(cx, cy, radius, wStart, wEnd); ctx.closePath()
      ctx.fillStyle = PALETTE[winnerIdx % PALETTE.length]; ctx.fill()
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 4
      ctx.shadowColor = '#fff'; ctx.shadowBlur = 24; ctx.stroke(); ctx.shadowBlur = 0
      const spotGrad = ctx.createRadialGradient(
        cx + Math.cos(wStart + sliceAngle / 2) * radius * 0.5,
        cy + Math.sin(wStart + sliceAngle / 2) * radius * 0.5, 0, cx, cy, radius
      )
      spotGrad.addColorStop(0, 'rgba(255,255,220,0.4)'); spotGrad.addColorStop(1, 'rgba(255,255,220,0)')
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, radius, wStart, wEnd); ctx.closePath()
      ctx.fillStyle = spotGrad; ctx.fill()
    }
  }, [currentAngle, activePool, idlePulse, marqueeLightOffset, tickerAngle, winnerIdx, phase, showNames])

  // ── Spin ─────────────────────────────────────────────────────────────────────
  const handleSpin = async () => {
    if (phase !== 'idle') return
    if (activePool.length < 2) {
      showToast('Need at least 2 present students to spin', 'error')
      return
    }
    setPhase('spinning')
    setWinnerIdx(null)
    setShowWinnerPopup(false)
    setWinnerPopupTag(null)

    const result = await performSpin(periodId, sessionId, fairnessMode, hardExcluded)
    if ('error' in result) {
      showToast(result.error ?? 'Unknown error', 'error')
      setPhase('idle')
      return
    }

    if (result.sessionId && !sessionId) setSessionId(result.sessionId)
    setLastSpinId(result.spinId)
    setLastSpinNo(result.spinNo)

    const wIdx = activePool.findIndex(s => s.id === result.winner.id)
    const sliceAngle = (2 * Math.PI) / activePool.length
    const targetSegmentCentre = -Math.PI / 2 - (wIdx + 0.5) * sliceAngle
    const seed = result.animationSeed
    const extraRotations = 6 + (seed % 4)
    const startAngle = currentAngleRef.current
    const targetAngle = startAngle + extraRotations * Math.PI * 2
      + ((targetSegmentCentre - (startAngle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2))

    const effectiveDuration = reducedMotion ? 1000 : spinDuration
    let startTime: number | null = null
    let lastTickAngle = startAngle
    const sliceStep = sliceAngle
    let skipRequested = false

    const skipHandler = (e: KeyboardEvent) => { if (e.key === 'Escape') skipRequested = true }
    window.addEventListener('keydown', skipHandler)

    const animate = (time: number) => {
      if (!startTime) startTime = time
      const elapsed = time - startTime
      const rawProgress = Math.min(elapsed / effectiveDuration, 1)
      const easedProgress = reducedMotion ? rawProgress : easeOut(rawProgress)
      const angle = startAngle + (targetAngle - startAngle) * easedProgress
      currentAngleRef.current = angle
      setCurrentAngle(angle)

      const angularVelocity = (targetAngle - startAngle) * (1 - easedProgress) / effectiveDuration * 1000
      const slicesCrossed = Math.floor(angle / sliceStep) - Math.floor(lastTickAngle / sliceStep)
      if (slicesCrossed !== 0) {
        setTickerAngle(Math.min(0.5, Math.abs(angularVelocity) * 0.03) * Math.sign(angularVelocity))
        setTimeout(() => setTickerAngle(0), 120)
        playTick(300 + Math.min(500, Math.abs(angularVelocity) * 0.5))
        lastTickAngle = angle
      }

      if (rawProgress < 1 && !skipRequested) {
        animFrameRef.current = requestAnimationFrame(animate)
      } else {
        window.removeEventListener('keydown', skipHandler)
        currentAngleRef.current = targetAngle
        setCurrentAngle(targetAngle)
        setWinnerIdx(wIdx)
        setLastWinner(result.winner)
        setPickedList(prev => [{ student: result.winner, spinNo: result.spinNo }, ...prev])
        setPhase('result')
        setTimeout(() => {
          setShowWinnerPopup(true)
          playFanfare()
        }, 400)
      }
    }
    animFrameRef.current = requestAnimationFrame(animate)
  }

  const handleSpinAgain = () => {
    setShowWinnerPopup(false)
    setWinnerIdx(null)
    setLastWinner(null)
    setWinnerPopupTag(null)
    setPhase('idle')
  }

  const handleHardExclude = () => {
    if (!lastWinner) return
    setHardExcluded(prev => [...prev, lastWinner!.id])
    showToast(`${lastWinner.name} removed from this session`, 'info')
    handleSpinAgain()
  }

  const handleUndo = async () => {
    if (!lastSpinId) return
    const result = await undoSpin(lastSpinId)
    if ('error' in result) {
      showToast(result.error ?? 'Unknown error', 'error')
    } else {
      setPickedList(prev => prev.filter((_, i) => i !== 0))
      showToast('Spin undone — weights restored', 'info')
      handleSpinAgain()
    }
  }

  const handleOutcomeTag = async (tag: string) => {
    if (!lastSpinId) return
    setWinnerPopupTag(tag)
    await setSpinOutcome(lastSpinId, tag)
    showToast(`Outcome recorded: ${tag}`)
  }

  useEffect(() => () => {
    cancelAnimationFrame(animFrameRef.current)
    cancelAnimationFrame(particleFrameRef.current)
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  }, [])

  // ─── Render ──────────────────────────────────────────────────────────────────
  return (
    /*
     * z-[9999] ensures we sit above the sidebar (z-40) and all other overlays.
     * We also use inline style position:fixed as a double guarantee.
     */
    <div
      ref={containerRef}
      className="flex flex-col select-none"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: '#0d0d1a',
        fontFamily: 'Inter, system-ui, sans-serif',
      }}
    >
      {/* ════════════════════════════════════════════════
          TOP BAR
      ════════════════════════════════════════════════ */}
      <div
        className="flex-shrink-0 flex items-center justify-between px-3 py-2 border-b border-white/10"
        style={{ background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(12px)' }}
      >
        {/* Left cluster */}
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-lg flex-shrink-0">🎡</span>
          <span className="text-white/90 font-bold text-sm hidden sm:inline flex-shrink-0">Fortune Wheel</span>
          <span className="text-white/35 text-xs hidden md:inline truncate">
            {activePool.length} in pool · {pickedList.length} picked
          </span>
        </div>

        {/* Right cluster */}
        <div className="flex items-center gap-1 flex-shrink-0">

          {/* Modify Wheel */}
          <button
            onClick={() => setShowSettingsPanel(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors"
            style={{ background: 'rgba(255,255,255,0.12)', color: 'rgba(255,255,255,0.85)' }}
            title="Wheel settings"
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 010 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.94-1.11.94h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 010-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28z" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            <span className="hidden sm:inline">Modify Wheel</span>
          </button>

          {/* Collapse left panel */}
          <button
            onClick={() => setLeftCollapsed(v => !v)}
            className="p-1.5 rounded-lg transition-colors"
            style={{
              background: leftCollapsed ? 'rgba(255,255,255,0.22)' : 'transparent',
              color: leftCollapsed ? '#fff' : 'rgba(255,255,255,0.5)',
            }}
            title={leftCollapsed ? 'Show pool list' : 'Hide pool list'}
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              {leftCollapsed
                ? <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5 21 12m0 0-7.5 7.5M21 12H3" />
                : <path strokeLinecap="round" strokeLinejoin="round" d="M18.75 19.5l-7.5-7.5 7.5-7.5m-6 15L5.25 12l7.5-7.5" />}
            </svg>
          </button>

          {/* Collapse right panel */}
          <button
            onClick={() => setRightCollapsed(v => !v)}
            className="p-1.5 rounded-lg transition-colors"
            style={{
              background: rightCollapsed ? 'rgba(255,255,255,0.22)' : 'transparent',
              color: rightCollapsed ? '#fff' : 'rgba(255,255,255,0.5)',
            }}
            title={rightCollapsed ? 'Show spin history' : 'Hide spin history'}
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              {rightCollapsed
                ? <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18" />
                : <path strokeLinecap="round" strokeLinejoin="round" d="M5.25 4.5l7.5 7.5-7.5 7.5m6-15l7.5 7.5-7.5 7.5" />}
            </svg>
          </button>

          {/* Fullscreen */}
          <button
            onClick={toggleFullscreen}
            className="p-1.5 rounded-lg transition-colors"
            style={{ color: 'rgba(255,255,255,0.5)' }}
            title="Fullscreen (F)"
          >
            {fullscreen ? (
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 9L3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5M15 15l5.25 5.25" />
              </svg>
            ) : (
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
              </svg>
            )}
          </button>

          {/* Close */}
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg transition-colors ml-1"
            style={{ color: 'rgba(255,255,255,0.5)' }}
            aria-label="Close wheel"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      {/* ════════════════════════════════════════════════
          MAIN 3-COLUMN LAYOUT
      ════════════════════════════════════════════════ */}
      <div className="flex-1 flex min-h-0 overflow-hidden">

        {/* ── LEFT PANEL (pool list) ────────────────────────────────────────── */}
        <div
          className="flex-shrink-0 flex flex-col overflow-hidden"
          style={{
            width: leftCollapsed ? 0 : 'clamp(180px, 14vw, 240px)',
            transition: 'width 300ms ease-in-out',
            background: 'rgba(0,0,0,0.35)',
            borderRight: '1px solid rgba(255,255,255,0.08)',
          }}
        >
          <div className="px-3 py-2.5 border-b border-white/10 flex items-center justify-between flex-shrink-0">
            <span className="text-white/60 text-[11px] uppercase tracking-widest font-semibold whitespace-nowrap">Pool</span>
            <span className="text-white/40 text-xs whitespace-nowrap">{activePool.length} eligible</span>
          </div>
          <div className="flex-1 overflow-y-auto py-2 px-2 space-y-0.5">
            {pool.map((s) => {
              const excluded = hardExcluded.includes(s.id)
              const justPicked = lastWinner?.id === s.id && phase === 'result'
              return (
                <div
                  key={s.id}
                  className="flex items-center gap-2 px-2 py-1 rounded-lg text-xs transition-colors"
                  style={{
                    background: justPicked ? 'rgba(234,179,8,0.2)' : excluded ? 'rgba(239,68,68,0.08)' : 'transparent',
                    color: justPicked ? '#fde68a' : excluded ? 'rgba(252,165,165,0.5)' : 'rgba(255,255,255,0.55)',
                    textDecoration: excluded ? 'line-through' : 'none',
                  }}
                >
                  <span className="font-mono font-bold w-12 flex-shrink-0" style={{ color: 'rgba(255,255,255,0.75)' }}>{s.roll_number}</span>
                  <span className="truncate">{s.name}</span>
                  {excluded && (
                    <button
                      onClick={() => setHardExcluded(prev => prev.filter(x => x !== s.id))}
                      className="ml-auto flex-shrink-0 text-[10px]"
                      style={{ color: 'rgba(252,165,165,0.7)' }}
                      title="Restore"
                    >↩</button>
                  )}
                </div>
              )
            })}
          </div>
          {hardExcluded.length > 0 && (
            <div className="px-3 py-2 border-t border-white/10 flex-shrink-0">
              <p className="text-[10px] uppercase tracking-wider" style={{ color: 'rgba(248,113,113,0.6)' }}>{hardExcluded.length} excluded</p>
            </div>
          )}
        </div>

        {/* ── CENTRE — WHEEL ───────────────────────────────────────────────── */}
        <div className="flex-1 flex flex-col items-center justify-center relative min-h-0 overflow-hidden">
          {/* Radial glow */}
          {!reducedMotion && (
            <div
              className="absolute inset-0 pointer-events-none"
              style={{ background: 'radial-gradient(ellipse at 50% 50%, rgba(26,35,126,0.18) 0%, transparent 70%)' }}
            />
          )}

          {/* Wheel canvas — square, fills all available space */}
          <div
            style={{
              // Use the smaller of width/height so the wheel is always square and fits
              width: 'min(calc(100% - 32px), calc(100vh - 148px))',
              height: 'min(calc(100% - 32px), calc(100vh - 148px))',
              maxWidth: '900px',
              maxHeight: '900px',
              position: 'relative',
            }}
          >
            <canvas
              ref={canvasRef}
              style={{ width: '100%', height: '100%', cursor: canSpin ? 'pointer' : 'default', display: 'block' }}
              onClick={canSpin ? handleSpin : undefined}
              aria-label="Fortune Wheel — click to spin"
            />
          </div>

          {activePool.length < 2 && (
            <p className="text-sm mt-3 text-center px-4" style={{ color: 'rgba(255,255,255,0.5)' }}>
              {activePool.length === 0 ? 'No present students — take attendance first' : 'Need at least 2 present students to spin'}
            </p>
          )}

          {/* SPIN button */}
          {phase === 'idle' && (
            <button
              onClick={handleSpin}
              disabled={!canSpin}
              className="mt-5 px-12 py-4 rounded-2xl text-2xl font-black tracking-widest transition-all duration-150 shadow-2xl"
              style={canSpin ? {
                background: 'linear-gradient(135deg, #ff4444, #ff8800)',
                color: '#fff',
                boxShadow: '0 8px 32px rgba(255,100,0,0.4)',
              } : {
                background: 'rgba(255,255,255,0.08)',
                color: 'rgba(255,255,255,0.3)',
                cursor: 'not-allowed',
              }}
              aria-label="Spin (Space or Enter)"
            >
              🎯 SPIN
            </button>
          )}

          {phase === 'spinning' && (
            <div className="mt-5 text-center">
              <p className="text-sm animate-pulse" style={{ color: 'rgba(255,255,255,0.6)' }}>Spinning…</p>
              <p className="text-xs mt-1" style={{ color: 'rgba(255,255,255,0.3)' }}>Press Esc to skip</p>
            </div>
          )}

          {phase === 'result' && !showWinnerPopup && (
            <button
              onClick={() => setShowWinnerPopup(true)}
              className="mt-5 px-8 py-3 rounded-xl font-semibold text-sm transition-colors"
              style={{
                background: 'rgba(234,179,8,0.2)',
                border: '1px solid rgba(234,179,8,0.35)',
                color: '#fde68a',
              }}
            >
              🏆 Show Winner
            </button>
          )}
        </div>

        {/* ── RIGHT PANEL (spin history) ────────────────────────────────────── */}
        <div
          className="flex-shrink-0 flex flex-col overflow-hidden"
          style={{
            width: rightCollapsed ? 0 : 'clamp(160px, 12vw, 220px)',
            transition: 'width 300ms ease-in-out',
            background: 'rgba(0,0,0,0.35)',
            borderLeft: '1px solid rgba(255,255,255,0.08)',
          }}
        >
          <div className="px-3 py-2.5 border-b border-white/10 flex-shrink-0">
            <span className="text-white/60 text-[11px] uppercase tracking-widest font-semibold whitespace-nowrap">Spin History</span>
          </div>
          <div className="flex-1 overflow-y-auto py-2 px-2 space-y-1">
            {pickedList.length === 0 ? (
              <p className="text-xs px-2 mt-2" style={{ color: 'rgba(255,255,255,0.25)' }}>No spins yet</p>
            ) : (
              pickedList.map((p, i) => (
                <div key={i} className="flex items-center gap-2 px-2 py-1.5 rounded-lg" style={{ background: 'rgba(255,255,255,0.05)' }}>
                  <span
                    className="w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-black text-white flex-shrink-0"
                    style={{ background: 'linear-gradient(135deg, #f59e0b, #f97316)' }}
                  >
                    {p.spinNo}
                  </span>
                  <div className="min-w-0">
                    <p className="font-mono text-xs font-bold" style={{ color: 'rgba(255,255,255,0.85)' }}>{p.student.roll_number}</p>
                    <p className="text-[10px] truncate" style={{ color: 'rgba(255,255,255,0.4)' }}>{p.student.name}</p>
                    {p.tag && <p className="text-[9px]" style={{ color: 'rgba(253,230,138,0.6)' }}>{p.tag}</p>}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* ════════════════════════════════════════════════
          WINNER POPUP MODAL — centred over everything
      ════════════════════════════════════════════════ */}
      {showWinnerPopup && lastWinner && (
        <div
          className="flex items-center justify-center p-4"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 10001,
            background: 'rgba(0,0,0,0.80)',
            backdropFilter: 'blur(10px)',
          }}
        >
          {/* Full-screen confetti canvas */}
          <canvas
            ref={particleCanvasRef}
            width={typeof window !== 'undefined' ? window.innerWidth : 1920}
            height={typeof window !== 'undefined' ? window.innerHeight : 1080}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              pointerEvents: 'none',
            }}
          />

          {/* Winner card */}
          <div
            className="relative w-full max-w-sm rounded-3xl overflow-hidden shadow-2xl"
            style={{
              zIndex: 1,
              background: 'linear-gradient(135deg, #1a0a2e 0%, #2d1a4a 50%, #0f1a2e 100%)',
              border: '1px solid rgba(255,215,0,0.35)',
              boxShadow: '0 0 60px rgba(255,165,0,0.35), 0 0 120px rgba(255,100,0,0.12)',
            }}
          >
            {/* Gold header */}
            <div
              className="px-6 pt-6 pb-4 text-center"
              style={{ background: 'linear-gradient(to bottom, rgba(255,215,0,0.18), transparent)' }}
            >
              <div className="text-5xl mb-2">🏆</div>
              <p
                className="text-xs font-semibold uppercase"
                style={{ color: 'rgba(253,230,138,0.85)', letterSpacing: '0.2em' }}
              >
                Winner · Spin #{lastSpinNo}
              </p>
            </div>

            {/* Name + roll */}
            <div className="px-6 pb-2 text-center">
              <p
                className="font-black leading-none mb-2"
                style={{
                  fontSize: 'clamp(2.5rem, 10vw, 4rem)',
                  color: '#fff',
                  textShadow: '0 0 30px rgba(255,215,0,0.55)',
                }}
              >
                {lastWinner.roll_number}
              </p>
              <p className="text-xl font-semibold" style={{ color: 'rgba(255,255,255,0.92)' }}>
                {lastWinner.name}
              </p>
            </div>

            {/* Outcome tags */}
            <div className="px-5 py-3">
              <p
                className="text-[10px] uppercase mb-2 text-center"
                style={{ color: 'rgba(255,255,255,0.4)', letterSpacing: '0.1em' }}
              >
                Tag outcome (optional)
              </p>
              <div className="flex flex-wrap gap-1.5 justify-center">
                {OUTCOME_TAGS.map((tag) => (
                  <button
                    key={tag}
                    onClick={() => handleOutcomeTag(tag)}
                    className="px-2.5 py-1 text-xs rounded-full transition-all"
                    style={winnerPopupTag === tag ? {
                      background: 'rgba(234,179,8,0.3)',
                      border: '1px solid rgba(234,179,8,0.65)',
                      color: '#fde68a',
                      fontWeight: 600,
                    } : {
                      background: 'rgba(255,255,255,0.08)',
                      border: '1px solid rgba(255,255,255,0.15)',
                      color: 'rgba(255,255,255,0.6)',
                    }}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            </div>

            {/* Action buttons */}
            <div className="px-5 pb-5 pt-1 grid grid-cols-2 gap-2">
              <button
                onClick={handleSpinAgain}
                className="py-3 rounded-2xl font-bold text-sm text-white transition-all active:scale-95"
                style={{ background: 'linear-gradient(135deg, #ff4444, #ff8800)' }}
              >
                🔄 Spin Again
              </button>
              <button
                onClick={handleUndo}
                className="py-3 rounded-2xl font-semibold text-sm transition-all active:scale-95"
                style={{ background: 'rgba(255,255,255,0.1)', color: 'rgba(255,255,255,0.75)' }}
              >
                ↩ Undo Pick
              </button>
              <button
                onClick={handleHardExclude}
                className="py-3 rounded-2xl font-semibold text-sm transition-all active:scale-95 col-span-2"
                style={{
                  background: 'rgba(239,68,68,0.18)',
                  border: '1px solid rgba(239,68,68,0.35)',
                  color: '#fca5a5',
                }}
              >
                🚫 Remove from Session
              </button>
              <button
                onClick={() => setShowWinnerPopup(false)}
                className="py-2 rounded-xl text-xs text-center transition-colors col-span-2"
                style={{ color: 'rgba(255,255,255,0.35)' }}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════════
          MODIFY WHEEL SETTINGS PANEL (centred modal)
      ════════════════════════════════════════════════ */}
      {showSettingsPanel && (
        <div
          className="flex items-center justify-center p-4"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 10002,
            background: 'rgba(0,0,0,0.65)',
            backdropFilter: 'blur(8px)',
          }}
          onClick={() => setShowSettingsPanel(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl overflow-hidden shadow-2xl"
            style={{ background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.12)' }}
            onClick={e => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
              <div className="flex items-center gap-2">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="rgba(255,255,255,0.6)">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 010 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.94-1.11.94h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 010-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28z" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
                <span className="font-semibold text-sm" style={{ color: '#fff' }}>Modify Wheel</span>
              </div>
              <button
                onClick={() => setShowSettingsPanel(false)}
                className="p-1.5 rounded-lg transition-colors"
                style={{ color: 'rgba(255,255,255,0.4)' }}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Settings body */}
            <div className="px-5 py-4 space-y-5">

              {/* Fairness mode */}
              <div>
                <p className="text-xs uppercase tracking-wider font-semibold mb-2" style={{ color: 'rgba(255,255,255,0.5)' }}>Selection Mode</p>
                <div className="space-y-1.5">
                  {([
                    { mode: 'smart', label: '⚖️ Smart Fair', desc: 'Fisher-Yates weighted — recent picks less likely' },
                    { mode: 'random', label: '🎲 Pure Random', desc: 'Equal chance every spin — classic Fisher-Yates' },
                    { mode: 'roundrobin', label: '🔄 Round Robin', desc: 'Each student picked once before anyone repeats' },
                  ] as { mode: FairnessMode; label: string; desc: string }[]).map(({ mode, label, desc }) => (
                    <button
                      key={mode}
                      onClick={() => setFairnessMode(mode)}
                      className="w-full text-left px-3 py-2.5 rounded-xl transition-all"
                      style={fairnessMode === mode ? {
                        background: 'rgba(255,255,255,0.15)',
                        border: '1px solid rgba(255,255,255,0.4)',
                        color: '#fff',
                      } : {
                        background: 'rgba(255,255,255,0.05)',
                        border: '1px solid rgba(255,255,255,0.1)',
                        color: 'rgba(255,255,255,0.6)',
                      }}
                    >
                      <p className="text-sm font-semibold">{label}</p>
                      <p className="text-[11px] mt-0.5" style={{ color: 'rgba(255,255,255,0.4)' }}>{desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Spin duration */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <p className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'rgba(255,255,255,0.5)' }}>Spin Duration</p>
                  <span className="text-xs font-mono" style={{ color: 'rgba(255,255,255,0.65)' }}>{spinDuration / 1000}s</span>
                </div>
                <input
                  type="range" min={3000} max={12000} step={1000}
                  value={spinDuration}
                  onChange={e => setSpinDuration(Number(e.target.value))}
                  className="w-full h-1.5"
                  style={{ accentColor: '#f97316' }}
                />
                <div className="flex justify-between text-[10px] mt-1" style={{ color: 'rgba(255,255,255,0.25)' }}>
                  <span>3s</span><span>12s</span>
                </div>
              </div>

              {/* Toggles */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs uppercase tracking-wider font-semibold mb-2" style={{ color: 'rgba(255,255,255,0.5)' }}>Sound</p>
                  <button
                    onClick={() => setSoundOn(v => !v)}
                    className="w-full py-2 rounded-xl text-sm font-semibold transition-all"
                    style={soundOn ? {
                      background: 'rgba(34,197,94,0.2)',
                      border: '1px solid rgba(34,197,94,0.4)',
                      color: '#86efac',
                    } : {
                      background: 'rgba(255,255,255,0.05)',
                      border: '1px solid rgba(255,255,255,0.1)',
                      color: 'rgba(255,255,255,0.4)',
                    }}
                  >
                    {soundOn ? '🔊 On' : '🔇 Off'}
                  </button>
                </div>
                <div>
                  <p className="text-xs uppercase tracking-wider font-semibold mb-2" style={{ color: 'rgba(255,255,255,0.5)' }}>Names on Wheel</p>
                  <button
                    onClick={() => setShowNames(v => !v)}
                    className="w-full py-2 rounded-xl text-sm font-semibold transition-all"
                    style={showNames ? {
                      background: 'rgba(59,130,246,0.2)',
                      border: '1px solid rgba(59,130,246,0.4)',
                      color: '#93c5fd',
                    } : {
                      background: 'rgba(255,255,255,0.05)',
                      border: '1px solid rgba(255,255,255,0.1)',
                      color: 'rgba(255,255,255,0.4)',
                    }}
                  >
                    {showNames ? '👁 Visible' : '🙈 Hidden'}
                  </button>
                </div>
              </div>

              {/* Info blurb */}
              <div
                className="p-3 rounded-xl"
                style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.08)' }}
              >
                <p className="text-[11px] leading-relaxed" style={{ color: 'rgba(255,255,255,0.4)' }}>
                  <span className="font-semibold" style={{ color: 'rgba(255,255,255,0.65)' }}>Fisher-Yates shuffle</span> is used for all modes — results are cryptographically secure. In Smart Fair mode, weights bias selection so recently picked students are less likely.
                </p>
              </div>
            </div>

            {/* Footer */}
            <div className="px-5 pb-5">
              <button
                onClick={() => setShowSettingsPanel(false)}
                className="w-full py-3 rounded-xl font-semibold text-sm transition-colors"
                style={{ background: 'rgba(255,255,255,0.1)', color: '#fff' }}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ARIA live region */}
      <div aria-live="assertive" aria-atomic="true" className="sr-only">
        {showWinnerPopup && lastWinner && `Winner: ${lastWinner.name}, roll number ${lastWinner.roll_number}`}
      </div>
    </div>
  )
}
