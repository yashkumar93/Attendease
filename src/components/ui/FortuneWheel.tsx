/* eslint-disable @typescript-eslint/no-explicit-any */
'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { performSpin, undoSpin, setSpinOutcome } from '@/app/actions/wheel'
import { useToast } from '@/components/ui/ToastProvider'

// ─── Vibrant palette ─────────────────────────────────────────────────────────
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

// ─── Smooth wheel-picker easing (fast start, natural deceleration) ───────────
function wheelPickerEase(t: number): number {
  // Cubic bezier approximation: fast then coasts to stop (like iOS picker)
  return 1 - Math.pow(1 - t, 3)                    // continuous ease-out cubic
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

  // ── Session state ────────────────────────────────────────────────────────────
  const [sessionId, setSessionId] = useState<number | null>(null)
  const [pool] = useState<WheelStudent[]>(presentStudents)
  const [hardExcluded, setHardExcluded] = useState<number[]>([])
  const [phase, setPhase] = useState<SpinPhase>('idle')
  const phaseRef = useRef<SpinPhase>('idle')

  // ── Settings ─────────────────────────────────────────────────────────────────
  const [fairnessMode, setFairnessMode] = useState<FairnessMode>('smart')
  const [soundOn, setSoundOn] = useState(true)
  const [showNames, setShowNames] = useState(true)
  const [spinDuration, setSpinDuration] = useState(4000) // faster default
  const [reducedMotion, setReducedMotion] = useState(false)
  const [showSettingsPanel, setShowSettingsPanel] = useState(false)

  // ── Animation refs (no React state in hot path) ───────────────────────────────
  const angleRef = useRef(0)                  // current wheel angle (radians)
  const tickerBendRef = useRef(0)             // ticker deflection
  const idlePulseRef = useRef(1)
  const marqueeTRef = useRef(0)
  const idleFrameRef = useRef<number>(0)

  // ── Winner state ──────────────────────────────────────────────────────────────
  const [lastWinner, setLastWinner] = useState<WheelStudent | null>(null)
  const [lastSpinId, setLastSpinId] = useState<number | null>(null)
  const [lastSpinNo, setLastSpinNo] = useState(0)
  const [spinCount, setSpinCount] = useState(0)

  // ── Winner popup ─────────────────────────────────────────────────────────────
  const [showWinnerPopup, setShowWinnerPopup] = useState(false)
  const [winnerPopupTag, setWinnerPopupTag] = useState<string | null>(null)
  const [winnerIdx, setWinnerIdx] = useState<number | null>(null)

  // ── Fullscreen ───────────────────────────────────────────────────────────────
  const [fullscreen, setFullscreen] = useState(false)

  // ── Particles ────────────────────────────────────────────────────────────────
  const particlesRef = useRef<any[]>([])
  const audioCtxRef = useRef<AudioContext | null>(null)

  // ── Button hover/active state ─────────────────────────────────────────────────
  const [btnHover, setBtnHover] = useState(false)
  const [btnActive, setBtnActive] = useState(false)

  const activePool = pool.filter(s => !hardExcluded.includes(s.id))
  const canSpin = activePool.length >= 2 && phase === 'idle'

  // ── Inject CSS to collapse sidebar + hide chat bubble when wheel is open ──────
  useEffect(() => {
    const style = document.createElement('style')
    style.id = 'fw-global-override'
    style.textContent = `
      /* Collapse the AttendEase sidebar */
      #sidebar-drawer {
        transform: translateX(-100%) !important;
        transition: transform 0.3s ease !important;
      }
      /* Hide mobile top bar */
      .lg\\:hidden.fixed.top-0.inset-x-0 {
        display: none !important;
      }
      /* Hide the assistant chat bubble */
      .chat-fab, .chat-backdrop {
        display: none !important;
      }
    `
    document.head.appendChild(style)
    return () => {
      document.getElementById('fw-global-override')?.remove()
    }
  }, [])

  // ── Reduced motion ───────────────────────────────────────────────────────────
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    setReducedMotion(mq.matches)
    const h = (e: MediaQueryListEvent) => setReducedMotion(e.matches)
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [])

  // ── Audio ─────────────────────────────────────────────────────────────────────
  const getAudioCtx = useCallback(() => {
    if (!audioCtxRef.current)
      audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)()
    return audioCtxRef.current
  }, [])

  const playTick = useCallback((freq = 440) => {
    if (!soundOn) return
    try {
      const ctx = getAudioCtx()
      if (ctx.state === 'suspended') ctx.resume()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain); gain.connect(ctx.destination)
      osc.frequency.value = freq; osc.type = 'triangle'
      gain.gain.setValueAtTime(0.12, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.06)
      osc.start(ctx.currentTime); osc.stop(ctx.currentTime + 0.06)
    } catch { /* ignore */ }
  }, [soundOn, getAudioCtx])

  const playFanfare = useCallback(() => {
    if (!soundOn) return
    try {
      const ctx = getAudioCtx()
      ;[523, 659, 784, 1047].forEach((freq, i) => {
        const osc = ctx.createOscillator(); const gain = ctx.createGain()
        osc.connect(gain); gain.connect(ctx.destination)
        osc.frequency.value = freq; osc.type = 'sawtooth'
        const t = ctx.currentTime + i * 0.1
        gain.gain.setValueAtTime(0, t)
        gain.gain.linearRampToValueAtTime(0.18, t + 0.04)
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.3)
        osc.start(t); osc.stop(t + 0.3)
      })
    } catch { /* ignore */ }
  }, [soundOn, getAudioCtx])

  // ─── DRAW WHEEL — called directly (no React state in hot path) ───────────────
  const drawWheel = useCallback((
    angle: number,
    pool: WheelStudent[],
    tickerBend: number,
    idlePulse: number,
    marqueeT: number,
    winnerIndex: number | null,
    isResult: boolean,
    showNamesFlag: boolean,
  ) => {
    const canvas = canvasRef.current
    if (!canvas || pool.length === 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    const size = canvas.clientWidth
    if (size === 0) return
    if (canvas.width !== size * dpr || canvas.height !== size * dpr) {
      canvas.width = size * dpr
      canvas.height = size * dpr
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const cx = size / 2, cy = size / 2
    const outerRadius = (size / 2) * 0.90 * idlePulse
    const radius = outerRadius * 0.94
    const sliceAngle = (2 * Math.PI) / pool.length

    ctx.clearRect(0, 0, size, size)

    // ── Rim shadow / glow
    ctx.save()
    ctx.shadowColor = 'rgba(100,100,255,0.3)'
    ctx.shadowBlur = 32
    ctx.beginPath(); ctx.arc(cx, cy, outerRadius + 10, 0, Math.PI * 2)
    ctx.fillStyle = '#11112a'; ctx.fill()
    ctx.restore()

    // ── Segments
    pool.forEach((student, i) => {
      const startAngle = angle + i * sliceAngle - Math.PI / 2
      const endAngle = startAngle + sliceAngle
      const color = PALETTE[i % PALETTE.length]
      const isWinner = isResult && winnerIndex === i

      ctx.beginPath(); ctx.moveTo(cx, cy)
      ctx.arc(cx, cy, radius, startAngle, endAngle); ctx.closePath()

      if (isResult && !isWinner) {
        // Dim non-winners
        ctx.fillStyle = shadeColor(color, -60)
        ctx.globalAlpha = 0.35
        ctx.fill()
        ctx.globalAlpha = 1
      } else {
        const midA = startAngle + sliceAngle / 2
        const grad = ctx.createLinearGradient(
          cx + Math.cos(midA) * radius * 0.25, cy + Math.sin(midA) * radius * 0.25,
          cx + Math.cos(midA) * radius,         cy + Math.sin(midA) * radius,
        )
        grad.addColorStop(0, color)
        grad.addColorStop(1, shadeColor(color, -30))
        ctx.fillStyle = grad
        if (isWinner) {
          ctx.shadowColor = color; ctx.shadowBlur = 20
        }
        ctx.fill()
        ctx.shadowBlur = 0
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.lineWidth = 1; ctx.stroke()

      // Label
      const labelAngle = startAngle + sliceAngle / 2
      const lx = cx + Math.cos(labelAngle) * radius * 0.66
      const ly = cy + Math.sin(labelAngle) * radius * 0.66
      ctx.save()
      ctx.translate(lx, ly); ctx.rotate(labelAngle + Math.PI / 2)
      if (isResult && winnerIndex !== i) ctx.globalAlpha = 0.25
      const fs = pool.length <= 20
        ? Math.max(10, Math.min(18, (radius * 0.28) / Math.sqrt(pool.length)))
        : Math.max(7, Math.min(12, (radius * 0.22) / Math.sqrt(pool.length)))
      ctx.font = `bold ${fs}px Inter,system-ui,sans-serif`
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = 4
      if (showNamesFlag && pool.length <= 30) {
        ctx.fillText(student.roll_number, 0, -fs * 0.65)
        ctx.font = `${Math.max(6, fs * 0.72)}px Inter,system-ui,sans-serif`
        ctx.fillText(student.name.split(' ')[0], 0, fs * 0.75)
      } else {
        ctx.fillText(student.roll_number, 0, 0)
      }
      ctx.globalAlpha = 1
      ctx.restore()
    })

    // ── Glossy rim ring
    const rimGrad = ctx.createRadialGradient(cx, cy, radius * 0.9, cx, cy, outerRadius + 14)
    rimGrad.addColorStop(0, 'rgba(20,20,60,0)')
    rimGrad.addColorStop(0.55, 'rgba(20,20,70,0.88)')
    rimGrad.addColorStop(1, 'rgba(5,5,25,0.98)')
    ctx.beginPath()
    ctx.arc(cx, cy, outerRadius + 14, 0, Math.PI * 2)
    ctx.arc(cx, cy, radius * 0.91, 0, Math.PI * 2, true)
    ctx.fillStyle = rimGrad; ctx.fill()

    // ── Marquee lights
    const litIndex = Math.floor(marqueeT * 3) % 3
    for (let l = 0; l < 44; l++) {
      const lAngle = (l / 44) * Math.PI * 2 + marqueeT * Math.PI * 2
      const lx2 = cx + Math.cos(lAngle) * (outerRadius + 5)
      const ly2 = cy + Math.sin(lAngle) * (outerRadius + 5)
      const on = l % 3 === litIndex
      ctx.beginPath(); ctx.arc(lx2, ly2, 4, 0, Math.PI * 2)
      ctx.fillStyle = on ? '#fffde7' : 'rgba(255,253,231,0.12)'
      if (on) { ctx.shadowColor = '#ffe082'; ctx.shadowBlur = 10 }
      ctx.fill(); ctx.shadowBlur = 0
    }

    // ── Centre hub
    const hubGrad = ctx.createRadialGradient(cx - 5, cy - 5, 2, cx, cy, 28)
    hubGrad.addColorStop(0, '#ffffff'); hubGrad.addColorStop(0.4, '#d0d0d0'); hubGrad.addColorStop(1, '#777')
    ctx.beginPath(); ctx.arc(cx, cy, 28, 0, Math.PI * 2)
    ctx.fillStyle = hubGrad
    ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 14; ctx.fill(); ctx.shadowBlur = 0
    ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = 2; ctx.stroke()

    // ── TICKER ARROW — large, prominent, pointing DOWN at top of wheel ──────────
    // Positioned at the very top of the wheel (12 o'clock), pointing inward
    const tickerY = cy - outerRadius - 2
    ctx.save()
    ctx.translate(cx, tickerY)
    ctx.rotate(tickerBend)
    // Shadow
    ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = 10
    // Outer stroke (white border for visibility)
    ctx.beginPath()
    ctx.moveTo(-14, -38)
    ctx.lineTo(14, -38)
    ctx.lineTo(0, 10)
    ctx.closePath()
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 3; ctx.stroke()
    // Fill
    ctx.beginPath()
    ctx.moveTo(-14, -38)
    ctx.lineTo(14, -38)
    ctx.lineTo(0, 10)
    ctx.closePath()
    // Gradient: bright red-orange
    const arrowGrad = ctx.createLinearGradient(0, -38, 0, 10)
    arrowGrad.addColorStop(0, '#ff6b35')
    arrowGrad.addColorStop(1, '#ff1744')
    ctx.fillStyle = arrowGrad; ctx.fill()
    ctx.shadowBlur = 0

    // Small circle at the base of the arrow
    ctx.beginPath(); ctx.arc(0, 12, 6, 0, Math.PI * 2)
    ctx.fillStyle = '#ff1744'
    ctx.shadowColor = '#ff1744'; ctx.shadowBlur = 8; ctx.fill(); ctx.shadowBlur = 0
    ctx.restore()
  }, [])

  // ── Idle animation loop (breath + marquee, all via refs, NO state) ────────────
  useEffect(() => {
    if (phase !== 'idle' || reducedMotion) return
    let t = 0
    const loop = () => {
      t += 0.016
      idlePulseRef.current = 1 + Math.sin(t * 1.2) * 0.012
      marqueeTRef.current = (marqueeTRef.current + 0.008) % 1
      drawWheel(
        angleRef.current,
        activePool,
        tickerBendRef.current,
        idlePulseRef.current,
        marqueeTRef.current,
        winnerIdx,
        phaseRef.current === 'result',
        showNames,
      )
      idleFrameRef.current = requestAnimationFrame(loop)
    }
    idleFrameRef.current = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(idleFrameRef.current)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, reducedMotion, activePool.length, hardExcluded.length, showNames, drawWheel])

  // ── Initial draw (also fires when pool/settings change) ───────────────────────
  useEffect(() => {
    drawWheel(angleRef.current, activePool, 0, 1, marqueeTRef.current, winnerIdx, phase === 'result', showNames)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePool.length, hardExcluded.length, showNames, drawWheel])

  // ── Keyboard shortcuts ───────────────────────────────────────────────────────
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (showSettingsPanel && e.key === 'Escape') { setShowSettingsPanel(false); return }
      if (showWinnerPopup && e.key === 'Escape') { setShowWinnerPopup(false); return }
      if ((e.key === ' ' || e.key === 'Enter' || e.key === 'PageDown') && phaseRef.current === 'idle' && !showSettingsPanel) {
        e.preventDefault()
        handleSpin()
      }
      if (e.key === 'f' || e.key === 'F') toggleFullscreen()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showSettingsPanel, showWinnerPopup])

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

  // ── Confetti particles ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!showWinnerPopup || reducedMotion) return
    const canvas = particleCanvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    canvas.width = window.innerWidth
    canvas.height = window.innerHeight
    const W = canvas.width, H = canvas.height
    const particles: any[] = []
    for (let i = 0; i < 200; i++) {
      particles.push({
        x: Math.random() < 0.5 ? Math.random() * 300 : W - Math.random() * 300,
        y: H * 0.6,
        vx: (Math.random() - 0.5) * 18,
        vy: -(Math.random() * 22 + 12),
        color: PALETTE[Math.floor(Math.random() * PALETTE.length)],
        size: Math.random() * 11 + 4,
        rotation: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 0.4,
        gravity: 0.4, life: 1,
        decay: Math.random() * 0.006 + 0.003,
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
        p.rotation += p.rotSpeed; p.life -= p.decay
        ctx.save(); ctx.globalAlpha = p.life
        ctx.translate(p.x, p.y); ctx.rotate(p.rotation)
        ctx.fillStyle = p.color
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.5)
        ctx.restore()
      }
      if (alive) particleFrameRef.current = requestAnimationFrame(draw)
    }
    particleFrameRef.current = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(particleFrameRef.current)
  }, [showWinnerPopup, reducedMotion])

  // ── SPIN ─────────────────────────────────────────────────────────────────────
  const handleSpin = async () => {
    if (phaseRef.current !== 'idle') return
    if (activePool.length < 2) {
      showToast('Need at least 2 present students to spin', 'error')
      return
    }

    phaseRef.current = 'spinning'
    setPhase('spinning')
    setShowWinnerPopup(false)
    setWinnerPopupTag(null)

    // Fire server call immediately
    const resultPromise = performSpin(periodId, sessionId, fairnessMode, hardExcluded)

    // Minimum spin time so animation isn't cut short
    const effectiveDuration = reducedMotion ? 800 : spinDuration
    const startAngle = angleRef.current
    // Spin 7-10 full rotations (randomly) — decided client-side for immediate start
    const preRotations = 7 + Math.floor(Math.random() * 3)
    // We'll correct the final landing once we get the winner from server
    let startTime: number | null = null
    let skipRequested = false
    let serverResult: Awaited<typeof resultPromise> | null = null
    let targetAngle = startAngle + preRotations * Math.PI * 2 // placeholder
    let finalised = false

    const skipHandler = (e: KeyboardEvent) => { if (e.key === 'Escape') skipRequested = true }
    window.addEventListener('keydown', skipHandler)

    // Fetch winner from server in parallel
    resultPromise.then(r => { serverResult = r })

    cancelAnimationFrame(idleFrameRef.current)

    let lastAngle = startAngle
    let lastTickAt = startAngle
    const sliceAngle = (2 * Math.PI) / activePool.length

    const animate = (time: number) => {
      if (!startTime) startTime = time
      const elapsed = time - startTime
      const rawProgress = Math.min(elapsed / effectiveDuration, 1)
      const easedProgress = reducedMotion ? rawProgress : wheelPickerEase(rawProgress)

      // If server replied and we're in the last 20% — lock in the target angle
      if (serverResult && !finalised && rawProgress > 0.8) {
        if ('error' in serverResult) {
          // Error — just finish wherever we are
          finalised = true
        } else {
          const sr = serverResult
          const wIdx = activePool.findIndex(s => s.id === sr.winner.id)
          const targetCentre = -Math.PI / 2 - (wIdx + 0.5) * sliceAngle
          // Align final angle so winner segment is at 12 o'clock
          const currentMod = targetAngle % (Math.PI * 2)
          const diff = ((targetCentre - currentMod) + Math.PI * 2) % (Math.PI * 2)
          targetAngle = targetAngle + diff
          finalised = true
        }
      }

      const angle = startAngle + (targetAngle - startAngle) * easedProgress
      angleRef.current = angle

      // Ticker bounce when crossing a segment boundary
      const slicesCrossed = Math.floor((angle - lastTickAt) / sliceAngle)
      if (slicesCrossed >= 1) {
        // Faster spins = less bend; slower = more
        const speed = (angle - lastAngle) / 0.016
        tickerBendRef.current = Math.min(0.45, Math.abs(speed) * 0.002)
        setTimeout(() => { tickerBendRef.current = 0 }, 100)
        playTick(260 + Math.min(600, Math.abs(speed) * 0.3))
        lastTickAt = angle
      }
      lastAngle = angle

      marqueeTRef.current = (marqueeTRef.current + 0.04) % 1
      drawWheel(angle, activePool, tickerBendRef.current, 1, marqueeTRef.current, null, false, showNames)

      if (rawProgress < 1 && !skipRequested) {
        animFrameRef.current = requestAnimationFrame(animate)
        return
      }

      // Animation done — wait for server if needed then finalise
      window.removeEventListener('keydown', skipHandler)

      const finishSpin = async () => {
        const result = serverResult ?? await resultPromise
        if ('error' in result) {
          showToast(result.error ?? 'Unknown error', 'error')
          phaseRef.current = 'idle'
          setPhase('idle')
          return
        }
        if (result.sessionId && !sessionId) setSessionId(result.sessionId)
        setLastSpinId(result.spinId)
        setLastSpinNo(result.spinNo)
        setSpinCount(c => c + 1)

        const wIdx = activePool.findIndex(s => s.id === result.winner.id)
        const targetCentre = -Math.PI / 2 - (wIdx + 0.5) * sliceAngle
        const currentMod = angleRef.current % (Math.PI * 2)
        const diff = ((targetCentre - currentMod) + Math.PI * 2) % (Math.PI * 2)
        const finalAngle = angleRef.current + diff
        angleRef.current = finalAngle

        // Snap draw
        drawWheel(finalAngle, activePool, 0, 1, marqueeTRef.current, wIdx, true, showNames)
        setWinnerIdx(wIdx)
        setLastWinner(result.winner)

        phaseRef.current = 'result'
        setPhase('result')

        setTimeout(() => {
          setShowWinnerPopup(true)
          playFanfare()
        }, 350)
      }

      finishSpin()
    }

    animFrameRef.current = requestAnimationFrame(animate)
  }

  const handleSpinAgain = () => {
    setShowWinnerPopup(false)
    setWinnerIdx(null)
    setLastWinner(null)
    setWinnerPopupTag(null)
    phaseRef.current = 'idle'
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
      showToast('Spin undone — weights restored', 'info')
      handleSpinAgain()
    }
  }

  const handleOutcomeTag = async (tag: string) => {
    if (!lastSpinId) return
    setWinnerPopupTag(tag)
    await setSpinOutcome(lastSpinId, tag)
    showToast(`Outcome: ${tag}`)
  }

  useEffect(() => () => {
    cancelAnimationFrame(animFrameRef.current)
    cancelAnimationFrame(particleFrameRef.current)
    cancelAnimationFrame(idleFrameRef.current)
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  }, [])

  // ─── RENDER ──────────────────────────────────────────────────────────────────
  return (
    <div
      className="flex flex-col select-none"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: '#080814',
        fontFamily: 'Inter, system-ui, sans-serif',
      }}
    >
      {/* ════ TOP BAR ════ */}
      <div
        className="flex-shrink-0 flex items-center justify-between px-4 py-2"
        style={{
          background: 'rgba(0,0,0,0.5)',
          backdropFilter: 'blur(12px)',
          borderBottom: '1px solid rgba(255,255,255,0.07)',
          minHeight: '44px',
        }}
      >
        <div className="flex items-center gap-3">
          <span className="text-base">🎡</span>
          <span className="text-white font-bold text-sm hidden sm:inline" style={{ letterSpacing: '-0.01em' }}>
            Fortune Wheel
          </span>
          <span className="text-xs hidden md:inline" style={{ color: 'rgba(255,255,255,0.35)' }}>
            {activePool.length} students · spin #{spinCount}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Modify Wheel */}
          <button
            onClick={() => setShowSettingsPanel(true)}
            className="flex items-center gap-1.5 text-xs font-semibold rounded-lg px-2.5 py-1.5 transition-colors"
            style={{ background: 'rgba(255,255,255,0.1)', color: 'rgba(255,255,255,0.8)' }}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 010 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.94-1.11.94h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 010-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28z" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            <span className="hidden sm:inline">Modify Wheel</span>
          </button>

          {/* Fullscreen */}
          <button
            onClick={toggleFullscreen}
            className="p-1.5 rounded-lg transition-colors"
            style={{ color: 'rgba(255,255,255,0.45)' }}
            title="Fullscreen (F)"
          >
            {fullscreen ? (
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 15v4.5M9 15H4.5M15 9h4.5M15 9V4.5M15 15h4.5M15 15v4.5" />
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
            style={{ color: 'rgba(255,255,255,0.45)' }}
            aria-label="Close wheel"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      {/* ════ WHEEL + BUTTON ════ */}
      <div className="flex-1 flex flex-col items-center justify-center relative min-h-0 overflow-hidden">
        {/* Ambient glow */}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{ background: 'radial-gradient(ellipse 60% 60% at 50% 50%, rgba(80,0,200,0.12) 0%, transparent 70%)' }}
        />

        {/* Canvas wrapper — fills space, stays square */}
        <div
          style={{
            position: 'relative',
            width: 'min(calc(100% - 24px), calc(100vh - 160px))',
            height: 'min(calc(100% - 24px), calc(100vh - 160px))',
            maxWidth: '920px',
            maxHeight: '920px',
          }}
        >
          <canvas
            ref={canvasRef}
            style={{
              width: '100%',
              height: '100%',
              display: 'block',
              cursor: canSpin ? 'pointer' : 'default',
            }}
            onClick={canSpin ? handleSpin : undefined}
            aria-label="Fortune Wheel — click to spin"
          />
        </div>

        {/* Not enough students message */}
        {activePool.length < 2 && (
          <p className="text-sm mt-3 text-center px-4" style={{ color: 'rgba(255,255,255,0.45)' }}>
            {activePool.length === 0
              ? 'No present students — take attendance first'
              : 'Need at least 2 students to spin'}
          </p>
        )}

        {/* ═══ SPIN BUTTON — Uiverse 3D perspective design ═══════════════════ */}
        {phase === 'idle' && canSpin && (
          <button
            onClick={handleSpin}
            onMouseEnter={() => setBtnHover(true)}
            onMouseLeave={() => { setBtnHover(false); setBtnActive(false) }}
            onMouseDown={() => setBtnActive(true)}
            onMouseUp={() => setBtnActive(false)}
            style={{
              marginTop: '20px',
              fontSize: '18px',
              padding: '0.9em 3.6em',
              cursor: 'pointer',
              transform: btnActive
                ? 'perspective(170px) rotateX(36deg) translateY(5px)'
                : btnHover
                ? 'perspective(180px) rotateX(30deg) translateY(2px)'
                : 'perspective(200px) rotateX(15deg)',
              color: 'white',
              fontWeight: 900,
              border: 'none',
              borderRadius: '6px',
              background: 'linear-gradient(0deg, rgba(63,94,251,1) 0%, rgba(70,135,252,1) 100%)',
              boxShadow: 'rgba(63,94,251,0.25) 0px 40px 29px 0px',
              willChange: 'transform',
              transition: 'transform 0.3s',
              borderBottom: '2px solid rgba(70,135,252,1)',
              letterSpacing: '0.12em',
            }}
            aria-label="Spin (Space or Enter)"
          >
            🎯 SPIN
          </button>
        )}

        {phase === 'idle' && !canSpin && (
          <p className="mt-5 text-sm" style={{ color: 'rgba(255,255,255,0.3)' }}>
            Need at least 2 present students
          </p>
        )}

        {phase === 'spinning' && (
          <div className="mt-5 text-center">
            <p className="text-sm animate-pulse" style={{ color: 'rgba(255,255,255,0.55)' }}>Spinning…</p>
            <p className="text-xs mt-1" style={{ color: 'rgba(255,255,255,0.25)' }}>Esc to skip</p>
          </div>
        )}

        {phase === 'result' && !showWinnerPopup && (
          <button
            onClick={() => setShowWinnerPopup(true)}
            className="mt-5 px-8 py-3 rounded-xl font-semibold text-sm transition-all"
            style={{
              background: 'rgba(234,179,8,0.18)',
              border: '1px solid rgba(234,179,8,0.4)',
              color: '#fde68a',
            }}
          >
            🏆 Show Winner
          </button>
        )}
      </div>

      {/* ════════════════════════════════════════════════
          WINNER POPUP MODAL
      ════════════════════════════════════════════════ */}
      {showWinnerPopup && lastWinner && (
        <div
          className="flex items-center justify-center p-4"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 10001,
            background: 'rgba(0,0,0,0.82)',
            backdropFilter: 'blur(12px)',
          }}
        >
          {/* Full-screen confetti */}
          <canvas
            ref={particleCanvasRef}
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
            className="relative w-full max-w-sm rounded-3xl overflow-hidden"
            style={{
              zIndex: 1,
              background: 'linear-gradient(135deg, #1a0a2e 0%, #2d1a4a 50%, #0f1a2e 100%)',
              border: '1px solid rgba(255,215,0,0.3)',
              boxShadow: '0 0 60px rgba(255,165,0,0.3), 0 0 120px rgba(255,100,0,0.1)',
            }}
          >
            {/* Gold header */}
            <div
              className="px-6 pt-6 pb-4 text-center"
              style={{ background: 'linear-gradient(to bottom, rgba(255,215,0,0.15), transparent)' }}
            >
              <div className="text-5xl mb-2">🏆</div>
              <p className="text-xs font-semibold uppercase" style={{ color: 'rgba(253,230,138,0.85)', letterSpacing: '0.2em' }}>
                Winner · Spin #{lastSpinNo}
              </p>
            </div>

            {/* Name + roll */}
            <div className="px-6 pb-2 text-center">
              <p
                className="font-black leading-none mb-2"
                style={{ fontSize: 'clamp(2.8rem, 10vw, 4.5rem)', color: '#fff', textShadow: '0 0 30px rgba(255,215,0,0.55)' }}
              >
                {lastWinner.roll_number}
              </p>
              <p className="text-xl font-semibold" style={{ color: 'rgba(255,255,255,0.9)' }}>{lastWinner.name}</p>
            </div>

            {/* Outcome tags */}
            <div className="px-5 py-3">
              <p className="text-[10px] uppercase mb-2 text-center" style={{ color: 'rgba(255,255,255,0.4)', letterSpacing: '0.1em' }}>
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

            {/* Actions */}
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
                className="py-2 rounded-xl text-xs text-center col-span-2"
                style={{ color: 'rgba(255,255,255,0.3)' }}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════════
          MODIFY WHEEL SETTINGS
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
            className="w-full max-w-sm rounded-2xl overflow-hidden"
            style={{ background: '#14142a', border: '1px solid rgba(255,255,255,0.1)' }}
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
              <span className="font-semibold text-sm text-white">Modify Wheel</span>
              <button onClick={() => setShowSettingsPanel(false)} className="p-1.5 rounded-lg" style={{ color: 'rgba(255,255,255,0.4)' }}>
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="px-5 py-4 space-y-5">
              {/* Fairness mode */}
              <div>
                <p className="text-xs uppercase tracking-wider font-semibold mb-2" style={{ color: 'rgba(255,255,255,0.45)' }}>Selection Mode</p>
                <div className="space-y-1.5">
                  {([
                    { mode: 'smart', label: '⚖️ Smart Fair', desc: 'Fisher-Yates weighted — recent picks less likely' },
                    { mode: 'random', label: '🎲 Pure Random', desc: 'Equal chance every spin' },
                    { mode: 'roundrobin', label: '🔄 Round Robin', desc: 'Each student once before repeating' },
                  ] as { mode: FairnessMode; label: string; desc: string }[]).map(({ mode, label, desc }) => (
                    <button key={mode} onClick={() => setFairnessMode(mode)}
                      className="w-full text-left px-3 py-2.5 rounded-xl transition-all"
                      style={fairnessMode === mode ? {
                        background: 'rgba(255,255,255,0.14)', border: '1px solid rgba(255,255,255,0.4)', color: '#fff',
                      } : {
                        background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.55)',
                      }}
                    >
                      <p className="text-sm font-semibold">{label}</p>
                      <p className="text-[11px] mt-0.5" style={{ color: 'rgba(255,255,255,0.35)' }}>{desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Spin duration */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <p className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'rgba(255,255,255,0.45)' }}>Spin Duration</p>
                  <span className="text-xs font-mono" style={{ color: 'rgba(255,255,255,0.6)' }}>{spinDuration / 1000}s</span>
                </div>
                <input type="range" min={2000} max={10000} step={500}
                  value={spinDuration}
                  onChange={e => setSpinDuration(Number(e.target.value))}
                  className="w-full h-1.5" style={{ accentColor: '#3f5efb' }} />
                <div className="flex justify-between text-[10px] mt-1" style={{ color: 'rgba(255,255,255,0.22)' }}>
                  <span>2s</span><span>10s</span>
                </div>
              </div>

              {/* Toggles */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs uppercase tracking-wider font-semibold mb-2" style={{ color: 'rgba(255,255,255,0.45)' }}>Sound</p>
                  <button onClick={() => setSoundOn(v => !v)} className="w-full py-2 rounded-xl text-sm font-semibold transition-all"
                    style={soundOn ? { background: 'rgba(34,197,94,0.18)', border: '1px solid rgba(34,197,94,0.4)', color: '#86efac' }
                      : { background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.4)' }}>
                    {soundOn ? '🔊 On' : '🔇 Off'}
                  </button>
                </div>
                <div>
                  <p className="text-xs uppercase tracking-wider font-semibold mb-2" style={{ color: 'rgba(255,255,255,0.45)' }}>Names on Wheel</p>
                  <button onClick={() => setShowNames(v => !v)} className="w-full py-2 rounded-xl text-sm font-semibold transition-all"
                    style={showNames ? { background: 'rgba(59,130,246,0.18)', border: '1px solid rgba(59,130,246,0.4)', color: '#93c5fd' }
                      : { background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.4)' }}>
                    {showNames ? '👁 Visible' : '🙈 Hidden'}
                  </button>
                </div>
              </div>

              <div className="p-3 rounded-xl" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)' }}>
                <p className="text-[11px] leading-relaxed" style={{ color: 'rgba(255,255,255,0.38)' }}>
                  <span style={{ color: 'rgba(255,255,255,0.6)', fontWeight: 600 }}>Fisher-Yates shuffle</span> — cryptographically secure selection. Smart Fair mode biases weights so recent picks are less likely.
                </p>
              </div>
            </div>

            <div className="px-5 pb-5">
              <button onClick={() => setShowSettingsPanel(false)}
                className="w-full py-3 rounded-xl font-semibold text-sm text-white transition-colors"
                style={{ background: 'rgba(255,255,255,0.1)' }}>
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
