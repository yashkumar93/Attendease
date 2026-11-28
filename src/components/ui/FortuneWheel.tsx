/* eslint-disable @typescript-eslint/no-explicit-any */
'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import type { CSSProperties } from 'react'
import { saveWheelSession } from '@/app/actions/wheel'
import { createClient } from '@/lib/supabase/client'
import {
  W0,
  P,
  R as RECOVERY_RATE,
  W_MIN,
  applySmallPoolCap,
  weightedRandomPick,
  randomSeed32,
  type FairnessMode,
  type WheelStudent,
  type SaveWheelSessionPayload,
} from '@/lib/wheel/algorithm'
import {
  FAIRNESS_MODES as MODES,
  OUTCOME_OPTIONS as OUTCOME_TAGS,
  discoveryChannelName,
  syncChannelName,
  type WheelRemoteCommand,
  type WheelRemoteState,
} from '@/lib/wheel/remoteTypes'
import { WheelRemote } from '@/components/ui/WheelRemote'
import { useToast } from '@/components/ui/ToastProvider'

// ─────────────────────────────────────────────────────────────────────────────
// Design constants
// ─────────────────────────────────────────────────────────────────────────────

/** Eight rich lacquer hues, ordered so neighbours always contrast. */
const PALETTE = ['#C0392B', '#2C5AA0', '#E2A922', '#2E7D4F', '#A23B72', '#1F7F86', '#D2691E', '#5B3A8E']
const DARK_TEXT = [false, false, true, false, false, false, false, false]

const TAU = Math.PI * 2
const BULBS = 24

/** Geometry as fractions of the wheel radius. */
const G = {
  panel: 0.858,   // outer edge of the colour panels
  peg: 0.83,      // brass peg ring
  textEnd: 0.79,  // roll numbers end here (reading outward)
  hub: 0.12,      // chrome hub cap radius
  bulb: 0.91,     // bulb ring
  pivot: 0.975,   // flapper pivot
  tip: 0.80,      // flapper tip
}

/** Flapper spring (≈9 Hz, lightly damped). */
const FLAP_K = 3200
const FLAP_B = 25

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface WheelProps {
  periodId: number
  presentStudents: WheelStudent[]
  weights: number[]
  onClose: () => void
}

type SpinPhase = 'idle' | 'spinning' | 'result'

interface SpinOk {
  winner: WheelStudent
  animationSeed: number
  spinNo: number
}

interface LocalSpin {
  spinNo: number
  winner: WheelStudent
  candidateIds: number[]
  weightsSnapshot: Record<number, number>
  outcomeTag: string | null
  createdAt: string
  preWeights: Map<number, number>
  prePickDelta: Map<number, number>
  preLastPickedAt: Map<number, string | null>
  preSmartTouched: boolean
}

interface Motion {
  t0: number
  start: number
  W: number          // wind-up (rad)
  Tw: number         // wind-up time (s)
  Ta: number         // acceleration time (s)
  omega0: number     // cruise speed (rad/s)
  n: number          // deceleration exponent
  durationS: number
  minDecel: number
  decel: { t1: number; a1: number; delta: number; T: number } | null
  result: SpinOk | null
  failed: string | null
  skip: boolean
  speed: number
  pool: WheelStudent[]
  winnerIdx: number
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const mod = (x: number, m: number) => ((x % m) + m) % m

/** Palette index for segment i of n — never equal to either neighbour (incl. wrap-around). */
function colorIndex(i: number, n: number): number {
  const idx = i % PALETTE.length
  if (n > 1 && i === n - 1 && idx === 0) return 3
  return idx
}

function setupCanvas(canvas: HTMLCanvasElement | null, w: number, h: number, scale: number) {
  if (!canvas || w <= 0 || h <= 0) return null
  const pw = Math.max(1, Math.round(w * scale))
  const ph = Math.max(1, Math.round(h * scale))
  if (canvas.width !== pw) canvas.width = pw
  if (canvas.height !== ph) canvas.height = ph
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0)
  ctx.clearRect(0, 0, w, h)
  return ctx
}

function lin(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, stops: [number, string][]) {
  const g = ctx.createLinearGradient(x0, y0, x1, y1)
  for (const [o, c] of stops) g.addColorStop(o, c)
  return g
}

function annulus(ctx: CanvasRenderingContext2D, c: number, ro: number, ri: number, fill: string | CanvasGradient) {
  ctx.beginPath()
  ctx.arc(c, c, ro, 0, TAU)
  ctx.arc(c, c, ri, 0, TAU, true)
  ctx.fillStyle = fill
  ctx.fill()
}

const FONT = 'Inter, "SF Pro Display", -apple-system, system-ui, sans-serif'

// ── Static outer ring: chrome bezels, gunmetal body, bulb sockets ────────────
function drawBase(canvas: HTMLCanvasElement | null, D: number, scale: number) {
  const ctx = setupCanvas(canvas, D, D, scale)
  if (!ctx) return
  const R = D / 2, c = R

  // Outer chrome bezel
  annulus(ctx, c, 0.985 * R, 0.95 * R, lin(ctx, c - R, c - R, c + R, c + R, [
    [0, '#f4f4f5'], [0.28, '#c9c9cc'], [0.55, '#6f6f73'], [0.8, '#3a3a3d'], [1, '#1f1f21'],
  ]))
  // Groove
  annulus(ctx, c, 0.95 * R, 0.944 * R, '#0b0b0c')
  // Gunmetal body
  annulus(ctx, c, 0.944 * R, 0.872 * R, '#18191c')
  if (typeof (ctx as any).createConicGradient === 'function') {
    const g: CanvasGradient = (ctx as any).createConicGradient(-Math.PI * 0.75, c, c)
    ;([
      [0, 'rgba(255,255,255,0.11)'], [0.07, 'rgba(255,255,255,0.02)'], [0.25, 'rgba(255,255,255,0)'],
      [0.5, 'rgba(255,255,255,0.06)'], [0.57, 'rgba(255,255,255,0.01)'], [0.75, 'rgba(255,255,255,0)'],
      [1, 'rgba(255,255,255,0.11)'],
    ] as [number, string][]).forEach(([o, col]) => g.addColorStop(o, col))
    annulus(ctx, c, 0.944 * R, 0.872 * R, g)
  }
  annulus(ctx, c, 0.944 * R, 0.872 * R, lin(ctx, c - R, c - R, c + R, c + R, [
    [0, 'rgba(255,255,255,0.07)'], [0.5, 'rgba(255,255,255,0)'], [1, 'rgba(0,0,0,0.32)'],
  ]))
  // Inner lip (faces the light from the opposite side)
  annulus(ctx, c, 0.872 * R, 0.85 * R, lin(ctx, c - R, c - R, c + R, c + R, [
    [0, '#2a2a2c'], [0.45, '#77777b'], [0.75, '#c8c8cb'], [1, '#ededee'],
  ]))
  // Specular streak on the outer bezel
  ctx.save()
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(255,255,255,0.55)'
  ctx.lineWidth = Math.max(1, 0.004 * R)
  ctx.beginPath()
  ctx.arc(c, c, 0.975 * R, Math.PI * 1.06, Math.PI * 1.42)
  ctx.stroke()
  ctx.restore()

  // Bulb sockets
  const sr = 0.033 * R
  for (let i = 0; i < BULBS; i++) {
    const a = -Math.PI / 2 + ((i + 0.5) / BULBS) * TAU
    const x = c + Math.cos(a) * G.bulb * R
    const y = c + Math.sin(a) * G.bulb * R
    const g = ctx.createRadialGradient(x, y, 0, x, y, sr)
    g.addColorStop(0, '#050505'); g.addColorStop(0.78, '#262629'); g.addColorStop(1, '#55555a')
    ctx.beginPath(); ctx.arc(x, y, sr, 0, TAU); ctx.fillStyle = g; ctx.fill()
    ctx.lineWidth = Math.max(0.75, 0.006 * R)
    ctx.strokeStyle = lin(ctx, x - sr, y - sr, x + sr, y + sr, [[0, '#e6e6e8'], [1, '#3c3c3f']])
    ctx.stroke()
  }
}

// ── Rotating layer: panels, brass dividers, roll numbers, pegs, hub collar ───
function drawRotor(canvas: HTMLCanvasElement | null, D: number, scale: number, pool: WheelStudent[], labelMode: LabelMode) {
  const ctx = setupCanvas(canvas, D, D, scale)
  if (!ctx) return
  const R = D / 2, c = R
  const rOut = G.panel * R
  const N = pool.length

  if (N === 0) {
    ctx.beginPath(); ctx.arc(c, c, rOut, 0, TAU); ctx.fillStyle = '#2a2a2d'; ctx.fill()
    return
  }
  const s = TAU / N

  // Panels with a soft bevelled edge
  for (let i = 0; i < N; i++) {
    const a0 = i * s - Math.PI / 2
    ctx.beginPath()
    ctx.moveTo(c, c)
    ctx.arc(c, c, rOut, a0, a0 + s)
    ctx.closePath()
    ctx.fillStyle = PALETTE[colorIndex(i, N)]
    ctx.fill()
    ctx.save()
    ctx.clip()
    ctx.lineWidth = 0.018 * R
    ctx.strokeStyle = 'rgba(255,255,255,0.10)'
    ctx.stroke()
    ctx.restore()
  }

  // Lacquer depth: darker toward the hub and under the rim
  const shade = ctx.createRadialGradient(c, c, 0, c, c, rOut)
  shade.addColorStop(0, 'rgba(0,0,0,0.55)')
  shade.addColorStop(0.2, 'rgba(0,0,0,0.30)')
  shade.addColorStop(0.38, 'rgba(0,0,0,0.06)')
  shade.addColorStop(0.62, 'rgba(255,255,255,0.05)')
  shade.addColorStop(0.86, 'rgba(0,0,0,0.03)')
  shade.addColorStop(1, 'rgba(0,0,0,0.26)')
  ctx.beginPath(); ctx.arc(c, c, rOut, 0, TAU); ctx.fillStyle = shade; ctx.fill()

  // Brass dividers
  if (N > 1) {
    const rIn = 0.15 * R
    for (let k = 0; k < N; k++) {
      const a = k * s - Math.PI / 2
      const cos = Math.cos(a), sin = Math.sin(a)
      ctx.beginPath()
      ctx.moveTo(c + cos * rIn, c + sin * rIn)
      ctx.lineTo(c + cos * rOut, c + sin * rOut)
      ctx.lineWidth = Math.max(1.2, 0.0062 * R)
      ctx.strokeStyle = '#b48c3c'
      ctx.stroke()
      ctx.lineWidth = Math.max(0.6, 0.0019 * R)
      ctx.strokeStyle = 'rgba(255,236,190,0.6)'
      ctx.stroke()
    }
  }

  // Labels — one uniform size, reading outward, ending near the rim.
  // Label is either the roll number or the student's first name, depending on labelMode.
  const getLabel = (st: WheelStudent) => {
    if (labelMode !== 'firstName') return st.roll_number
    const parts = st.name.trim().split(/\s+/).filter(Boolean)
    // Skip leading "MD" / "MD." prefix so the second name is shown instead
    if (parts.length > 1 && /^md\.?$/i.test(parts[0])) return parts[1]
    return parts[0] ?? st.roll_number
  }
  const chord = (r: number) => 2 * r * Math.sin(Math.min(s, Math.PI) / 2)
  let fs = Math.min(0.105 * R, 0.68 * chord(0.68 * R))
  ctx.font = `700 ${fs}px ${FONT}`
  const maxLen = 0.42 * R
  let widest = 0
  for (const st of pool) widest = Math.max(widest, ctx.measureText(getLabel(st)).width)
  if (widest > maxLen) fs *= maxLen / widest
  ctx.font = `700 ${fs}px ${FONT}`
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  for (let i = 0; i < N; i++) {
    const dark = DARK_TEXT[colorIndex(i, N)]
    ctx.save()
    ctx.translate(c, c)
    ctx.rotate(i * s - Math.PI / 2 + s / 2)
    ctx.shadowColor = dark ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.45)'
    ctx.shadowBlur = fs * 0.14 * scale
    ctx.fillStyle = dark ? '#1d1d1f' : '#ffffff'
    ctx.fillText(getLabel(pool[i]), G.textEnd * R, fs * 0.04)
    ctx.restore()
  }

  // Brass pegs on every divider (radially symmetric so rotation never looks wrong)
  if (N > 1) {
    const pr = Math.min(0.019 * R, 0.24 * chord(G.peg * R))
    for (let k = 0; k < N; k++) {
      const a = k * s - Math.PI / 2
      const x = c + Math.cos(a) * G.peg * R
      const y = c + Math.sin(a) * G.peg * R
      const ao = ctx.createRadialGradient(x, y, 0, x, y, pr * 1.8)
      ao.addColorStop(0, 'rgba(0,0,0,0.45)'); ao.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.beginPath(); ctx.arc(x, y, pr * 1.8, 0, TAU); ctx.fillStyle = ao; ctx.fill()
      const dome = ctx.createRadialGradient(x, y, 0, x, y, pr)
      dome.addColorStop(0, '#fff6d8'); dome.addColorStop(0.22, '#f3d27a'); dome.addColorStop(0.6, '#c39234')
      dome.addColorStop(0.88, '#7a5414'); dome.addColorStop(1, '#3e2a08')
      ctx.beginPath(); ctx.arc(x, y, pr, 0, TAU); ctx.fillStyle = dome; ctx.fill()
    }
  }

  // Brass collar around the hub
  const collar = ctx.createRadialGradient(c, c, 0.11 * R, c, c, 0.155 * R)
  collar.addColorStop(0, '#9c7426'); collar.addColorStop(0.5, '#e8c877'); collar.addColorStop(1, '#8a6420')
  annulus(ctx, c, 0.155 * R, 0.11 * R, collar)
  ctx.beginPath(); ctx.arc(c, c, 0.155 * R, 0, TAU)
  ctx.lineWidth = Math.max(0.75, 0.003 * R); ctx.strokeStyle = 'rgba(0,0,0,0.45)'; ctx.stroke()
}

// ── Flapper: crimson leather tongue on a chrome boss ─────────────────────────
function drawFlapper(canvas: HTMLCanvasElement | null, D: number, scale: number) {
  const R = D / 2
  const W = 0.16 * R, H = 0.27 * R
  const ctx = setupCanvas(canvas, W, H, scale)
  if (!ctx) return
  const px = W / 2, py = 0.06 * R
  const ty = py + (G.pivot - G.tip) * R
  const hw = 0.036 * R, tr = 0.009 * R
  const path = () => {
    ctx.beginPath()
    ctx.arc(px, py, hw, Math.PI, 0)
    ctx.lineTo(px + tr, ty)
    ctx.arc(px, ty, tr, 0, Math.PI)
    ctx.closePath()
  }

  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.5)'
  ctx.shadowBlur = 0.022 * R * scale
  ctx.shadowOffsetX = 0.004 * R * scale
  ctx.shadowOffsetY = 0.012 * R * scale
  path(); ctx.fillStyle = '#8f0f1a'; ctx.fill()
  ctx.restore()

  path(); ctx.fillStyle = lin(ctx, px - hw, 0, px + hw, 0, [[0, '#e5414b'], [0.45, '#c11826'], [1, '#6d0910']]); ctx.fill()
  path(); ctx.fillStyle = lin(ctx, 0, py - hw, 0, ty, [[0, 'rgba(255,255,255,0.18)'], [0.5, 'rgba(255,255,255,0)'], [1, 'rgba(0,0,0,0.15)']]); ctx.fill()
  path(); ctx.lineWidth = Math.max(0.75, 0.003 * R); ctx.strokeStyle = 'rgba(40,0,4,0.6)'; ctx.stroke()

  ctx.beginPath()
  ctx.moveTo(px - hw * 0.62, py + hw * 0.5)
  ctx.lineTo(px - tr * 0.4, ty - tr * 1.5)
  ctx.strokeStyle = 'rgba(255,255,255,0.35)'
  ctx.lineWidth = Math.max(0.6, 0.0025 * R)
  ctx.lineCap = 'round'
  ctx.stroke()

  const br = 0.026 * R
  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.45)'
  ctx.shadowBlur = 0.01 * R * scale
  ctx.shadowOffsetY = 0.004 * R * scale
  const bg = ctx.createRadialGradient(px - br * 0.35, py - br * 0.4, br * 0.05, px, py, br)
  bg.addColorStop(0, '#ffffff'); bg.addColorStop(0.4, '#d6d6d9'); bg.addColorStop(0.85, '#7d7d82'); bg.addColorStop(1, '#4a4a4e')
  ctx.beginPath(); ctx.arc(px, py, br, 0, TAU); ctx.fillStyle = bg; ctx.fill()
  ctx.restore()
  ctx.beginPath(); ctx.arc(px, py, br * 0.32, 0, TAU); ctx.fillStyle = '#2b2b2e'; ctx.fill()
  ctx.lineWidth = Math.max(0.5, 0.0015 * R); ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.stroke()
}

// ── Hub: brushed chrome cap with engraved SPIN ───────────────────────────────
function drawHub(canvas: HTMLCanvasElement | null, size: number, scale: number) {
  const ctx = setupCanvas(canvas, size, size, scale)
  if (!ctx) return
  const r = size / 2, c = r

  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.55)'
  ctx.shadowBlur = 0.14 * r * scale
  ctx.shadowOffsetY = 0.05 * r * scale
  ctx.beginPath(); ctx.arc(c, c, r * 0.94, 0, TAU); ctx.fillStyle = '#7a7a7e'; ctx.fill()
  ctx.restore()

  ctx.beginPath(); ctx.arc(c, c, r * 0.94, 0, TAU)
  ctx.fillStyle = lin(ctx, 0, 0, size, size, [[0, '#ffffff'], [0.4, '#d4d4d7'], [0.75, '#7c7c80'], [1, '#3a3a3d']])
  ctx.fill()

  const fr = r * 0.78
  const face = ctx.createRadialGradient(c - 0.3 * r, c - 0.35 * r, 0, c, c, fr)
  face.addColorStop(0, '#ffffff'); face.addColorStop(0.35, '#ececee'); face.addColorStop(0.8, '#b4b4b8'); face.addColorStop(1, '#8e8e93')
  ctx.beginPath(); ctx.arc(c, c, fr, 0, TAU); ctx.fillStyle = face; ctx.fill()

  if (typeof (ctx as any).createConicGradient === 'function') {
    const g: CanvasGradient = (ctx as any).createConicGradient(0, c, c)
    for (let k = 0; k <= 16; k++) g.addColorStop(k / 16, k % 2 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.16)')
    ctx.beginPath(); ctx.arc(c, c, fr, 0, TAU); ctx.fillStyle = g; ctx.fill()
  }
  ctx.beginPath(); ctx.arc(c, c, fr, 0, TAU)
  ctx.lineWidth = Math.max(0.75, 0.02 * r); ctx.strokeStyle = 'rgba(0,0,0,0.28)'; ctx.stroke()

  ctx.font = `600 ${0.25 * r}px ${FONT}`
  ;(ctx as any).letterSpacing = `${0.05 * r}px`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = 'rgba(255,255,255,0.75)'
  ctx.fillText('SPIN', c + 0.025 * r, c + Math.max(1, 0.025 * r))
  ctx.fillStyle = 'rgba(38,38,42,0.72)'
  ctx.fillText('SPIN', c + 0.025 * r, c)
}

function wedgePath(a0: number, a1: number, r: number) {
  const large = a1 - a0 > Math.PI ? 1 : 0
  const f = (n: number) => n.toFixed(5)
  return `M0 0 L${f(r * Math.cos(a0))} ${f(r * Math.sin(a0))} A${r} ${r} 0 ${large} 1 ${f(r * Math.cos(a1))} ${f(r * Math.sin(a1))} Z`
}

type LabelMode = 'roll' | 'firstName'

function readSettings(): { mode: FairnessMode; sound: boolean; duration: number; labelMode: LabelMode } {
  const fallback = { mode: 'smart' as FairnessMode, sound: true, duration: 4500, labelMode: 'roll' as LabelMode }
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem('fw-settings')
    if (!raw) return fallback
    const p = JSON.parse(raw)
    return {
      mode: ['smart', 'random', 'roundrobin'].includes(p.mode) ? p.mode : fallback.mode,
      sound: typeof p.sound === 'boolean' ? p.sound : fallback.sound,
      duration: typeof p.duration === 'number' ? Math.min(10000, Math.max(3000, p.duration)) : fallback.duration,
      labelMode: p.labelMode === 'firstName' ? 'firstName' : 'roll',
    }
  } catch {
    return fallback
  }
}

type AudioBundle = { ctx: AudioContext; noise: AudioBuffer; winnerBuffer: AudioBuffer | null }

function ensureAudioCtx(ref: { current: AudioBundle | null }) {
  if (!ref.current) {
    try {
      const Ctx = window.AudioContext || (window as any).webkitAudioContext
      const ctx: AudioContext = new Ctx()
      const len = Math.floor(ctx.sampleRate * 0.03)
      const noise = ctx.createBuffer(1, len, ctx.sampleRate)
      const d = noise.getChannelData(0)
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3)
      ref.current = { ctx, noise, winnerBuffer: null }
      // Pre-fetch and decode the winner MP3 so it's ready by first reveal
      fetch('/sounds/fahhhhh.mp3')
        .then(r => r.arrayBuffer())
        .then(ab => ctx.decodeAudioData(ab))
        .then(buf => { if (ref.current) ref.current.winnerBuffer = buf })
        .catch(() => { /* graceful – falls back to chime */ })
    } catch {
      return null
    }
  }
  if (ref.current.ctx.state === 'suspended') ref.current.ctx.resume().catch(() => {})
  return ref.current
}

/** Short filtered noise burst — a plastic flapper click, not a beep. */
function playTickSound(ref: { current: AudioBundle | null }, soundEnabled: boolean, intensity: number) {
  if (!soundEnabled || !ref.current) return
  try {
    const { ctx, noise } = ref.current
    const src = ctx.createBufferSource()
    src.buffer = noise
    src.playbackRate.value = 0.9 + Math.random() * 0.2
    const bp = ctx.createBiquadFilter()
    bp.type = 'bandpass'
    bp.frequency.value = 1700 + 1700 * intensity
    bp.Q.value = 1.8
    const g = ctx.createGain()
    g.gain.value = 0.35 + 0.4 * intensity
    src.connect(bp).connect(g).connect(ctx.destination)
    src.start()
  } catch { /* ignore */ }
}

/** Two soft bell notes for the reveal. */
function playChimeSound(ref: { current: AudioBundle | null }, soundEnabled: boolean) {
  if (!soundEnabled) return
  const a = ensureAudioCtx(ref)
  if (!a) return
  try {
    const { ctx } = a
    const t0 = ctx.currentTime + 0.01
    ;([[880, 0], [1318.5, 0.12]] as [number, number][]).forEach(([f, delay]) => {
      ;([[f, 1, 1.6], [f * 2.76, 0.16, 0.7], [f * 5.4, 0.05, 0.4]] as [number, number, number][]).forEach(([fr, amp, dur]) => {
        const o = ctx.createOscillator()
        o.type = 'sine'
        o.frequency.value = fr
        const g = ctx.createGain()
        const st = t0 + delay
        g.gain.setValueAtTime(0, st)
        g.gain.linearRampToValueAtTime(0.16 * amp, st + 0.006)
        g.gain.exponentialRampToValueAtTime(0.0001, st + dur)
        o.connect(g).connect(ctx.destination)
        o.start(st)
        o.stop(st + dur + 0.05)
      })
    })
  } catch { /* ignore */ }
}

// ─────────────────────────────────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────────────────────────────────

export function FortuneWheel({ periodId, presentStudents, weights, onClose }: WheelProps) {
  const { showToast } = useToast()

  // ── DOM refs ────────────────────────────────────────────────────────────────
  const stageRef = useRef<HTMLDivElement>(null)
  const baseRef = useRef<HTMLCanvasElement>(null)
  const rotorRef = useRef<HTMLDivElement>(null)
  const rotorCanvasRef = useRef<HTMLCanvasElement>(null)
  const flapperRef = useRef<HTMLCanvasElement>(null)
  const hubCanvasRef = useRef<HTMLCanvasElement>(null)
  const bulbRefs = useRef<(HTMLDivElement | null)[]>([])
  const confettiRef = useRef<HTMLCanvasElement>(null)

  // ── Data ────────────────────────────────────────────────────────────────────
  const [pool] = useState<WheelStudent[]>(() =>
    [...presentStudents].sort((a, b) => a.roll_number.localeCompare(b.roll_number, undefined, { numeric: true }))
  )
  const activePool = pool
  const poolKey = activePool.map(s => s.id).join(',')
  const N = activePool.length

  // ── Session / result state ──────────────────────────────────────────────────
  const [phase, setPhase] = useState<SpinPhase>('idle')
  const [lastWinner, setLastWinner] = useState<WheelStudent | null>(null)
  const [lastSpinNo, setLastSpinNo] = useState(0)
  const [spinCount, setSpinCount] = useState(0)
  const [winnerIdx, setWinnerIdx] = useState<number | null>(null)
  const [showWinnerPopup, setShowWinnerPopup] = useState(false)
  const [winnerTag, setWinnerTag] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  // ── Phone remote state (small screen = remote, desktop = projector wheel) ──
  const [instanceId] = useState(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`
  )
  const [viewRole, setViewRole] = useState<'projector' | 'remote'>(() =>
    typeof window !== 'undefined' && window.innerWidth < 768 ? 'remote' : 'projector'
  )
  const [syncIdentity, setSyncIdentity] = useState<{ userId: string; periodLabel: string } | null>(null)
  const [remoteCount, setRemoteCount] = useState(0)
  const [showRemoteModal, setShowRemoteModal] = useState(false)
  const [copiedLink, setCopiedLink] = useState(false)
  const syncChannelRef = useRef<ReturnType<ReturnType<typeof createClient>['channel']> | null>(null)

  // ── Settings (persisted per browser) ────────────────────────────────────────
  const [initial] = useState(readSettings)
  const [fairnessMode, setFairnessMode] = useState<FairnessMode>(initial.mode)
  const [soundOn, setSoundOn] = useState(initial.sound)
  const [spinDuration, setSpinDuration] = useState(initial.duration)
  const [labelMode, setLabelMode] = useState<LabelMode>(initial.labelMode)
  const [showSettings, setShowSettings] = useState(false)
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-reduced-motion: reduce)').matches : false
  )
  const [fullscreen, setFullscreen] = useState(false)

  // ── Layout ──────────────────────────────────────────────────────────────────
  const [D, setD] = useState(0)
  const [fontsReady, setFontsReady] = useState(() =>
    typeof document === 'undefined' || !(document as any).fonts?.load
  )

  // ── In-memory session state (no DB round-trips until session ends) ──────────
  const startedAtRef = useRef('')
  const weightsMapRef = useRef<Map<number, number>>(new Map())
  const pickDeltaRef = useRef<Map<number, number>>(new Map())
  const lastPickedAtRef = useRef<Map<number, string | null>>(new Map())
  const smartTouchedRef = useRef(false)
  const spinsRef = useRef<LocalSpin[]>([])
  const savedRef = useRef(false)

  // ── Animation refs (the hot path never touches React state) ─────────────────
  const phaseRef = useRef<SpinPhase>('idle')
  const angleRef = useRef(0)
  const prevAngleRef = useRef(0)
  const segRef = useRef(TAU / Math.max(1, pool.length))
  const motionRef = useRef<Motion | null>(null)
  const flapRef = useRef({ theta: 0, vel: 0 })
  const loopRef = useRef(0)
  const lastFrameRef = useRef(0)
  const lastTickIdxRef = useRef(0)
  const lastTickTimeRef = useRef(0)
  const bulbPhaseRef = useRef(0)
  const celebrateUntilRef = useRef(0)
  const soundRef = useRef(soundOn)
  const reducedRef = useRef(reducedMotion)
  const toastRef = useRef(showToast)
  const fairnessRef = useRef(fairnessMode)
  const periodIdRef = useRef(periodId)
  const poolRef = useRef(pool)
  const audioRef = useRef<AudioBundle | null>(null)

  useEffect(() => {
    startedAtRef.current = new Date().toISOString()
    const wm = new Map<number, number>()
    const pd = new Map<number, number>()
    const lp = new Map<number, string | null>()
    presentStudents.forEach((s, i) => {
      wm.set(s.id, weights[i] ?? W0)
      pd.set(s.id, 0)
      lp.set(s.id, null)
    })
    weightsMapRef.current = wm
    pickDeltaRef.current = pd
    lastPickedAtRef.current = lp
  // Seeded once from getWheelPool snapshot when wheel opens
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    soundRef.current = soundOn
    reducedRef.current = reducedMotion
    toastRef.current = showToast
    fairnessRef.current = fairnessMode
    periodIdRef.current = periodId
    poolRef.current = pool
  }, [soundOn, reducedMotion, showToast, fairnessMode, periodId, pool])

  const canSpin = N >= 2 && phase !== 'spinning'

  // ── Collapse the app sidebar + hide the assistant while the wheel is open ──
  useEffect(() => {
    const style = document.createElement('style')
    style.id = 'fw-global-override'
    style.textContent = `
      #sidebar-drawer { transform: translateX(-100%) !important; transition: transform .3s ease !important; }
      .lg\\:hidden.fixed.top-0.inset-x-0 { display: none !important; }
      .chat-fab, .chat-backdrop { display: none !important; }
    `
    document.head.appendChild(style)
    return () => { document.getElementById('fw-global-override')?.remove() }
  }, [])

  // ── Persist settings ────────────────────────────────────────────────────────
  useEffect(() => {
    try {
      window.localStorage.setItem('fw-settings', JSON.stringify({ mode: fairnessMode, sound: soundOn, duration: spinDuration, labelMode }))
    } catch { /* ignore */ }
  }, [fairnessMode, soundOn, spinDuration, labelMode])

  // ── Reduced motion / fullscreen / fonts ─────────────────────────────────────
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const h = (e: MediaQueryListEvent) => setReducedMotion(e.matches)
    mq.addEventListener('change', h)
    const fs = () => setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', fs)
    const fonts = (document as any).fonts
    if (fonts?.load) {
      Promise.all([fonts.load(`700 40px Inter`), fonts.load(`600 40px Inter`)])
        .then(() => setFontsReady(true))
        .catch(() => setFontsReady(true))
    }
    return () => {
      mq.removeEventListener('change', h)
      document.removeEventListener('fullscreenchange', fs)
    }
  }, [])

  // ── Size the wheel to the largest square that fits ──────────────────────────
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setD(Math.max(240, Math.floor(Math.min(width - 32, height - 8))))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // ── Spin completion (called from the animation loop) ────────────────────────
  const finishSpin = useCallback((m: Motion, now: number) => {
    const final = mod(angleRef.current, TAU)
    angleRef.current = final
    prevAngleRef.current = final
    lastTickIdxRef.current = Math.floor(final / segRef.current)

    if (m.failed || !m.result) {
      toastRef.current(m.failed ?? 'Spin failed', 'error')
      phaseRef.current = 'idle'
      setPhase('idle')
      return
    }
    const r = m.result
    setLastSpinNo(r.spinNo)
    setLastWinner(r.winner)
    setWinnerIdx(m.winnerIdx)
    phaseRef.current = 'result'
    setPhase('result')
    celebrateUntilRef.current = now + 2600
    window.setTimeout(() => {
      setShowWinnerPopup(true)
      // Play the winner reveal sound: MP3 track if loaded, chime as fallback
      if (soundRef.current && audioRef.current?.winnerBuffer) {
        try {
          const src = audioRef.current.ctx.createBufferSource()
          src.buffer = audioRef.current.winnerBuffer
          src.connect(audioRef.current.ctx.destination)
          src.start()
        } catch { /* ignore */ }
      } else {
        playChimeSound(audioRef, soundRef.current)
      }
    }, 450)
  }, [])

  // ── The single animation loop: wheel motion, flapper physics, bulbs, ticks ─
  const ensureLoop = useCallback(() => {
    if (loopRef.current) return
    lastFrameRef.current = 0

    const tick = (now: number) => {
      const last = lastFrameRef.current || now
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000))
      lastFrameRef.current = now

      const m = motionRef.current
      if (m) {
        const t = (now - m.t0) / 1000
        if (m.decel) {
          const d = m.decel
          const tau = m.skip ? 1 : Math.min(1, Math.max(0, (t - d.t1) / d.T))
          angleRef.current = d.a1 + d.delta * (1 - Math.pow(1 - tau, m.n))
          m.speed = m.omega0 * Math.pow(1 - tau, m.n - 1)
          if (tau >= 1) {
            motionRef.current = null
            finishSpin(m, now)
          }
        } else {
          let angle: number
          if (t < m.Tw) {
            angle = m.start - m.W * Math.pow(Math.sin((t / m.Tw) * Math.PI / 2), 2)
            m.speed = 0
          } else if (t < m.Tw + m.Ta) {
            const tt = t - m.Tw
            angle = m.start - m.W + (0.5 * m.omega0 * tt * tt) / m.Ta
            m.speed = (m.omega0 * tt) / m.Ta
          } else {
            angle = m.start - m.W + 0.5 * m.omega0 * m.Ta + m.omega0 * (t - m.Tw - m.Ta)
            m.speed = m.omega0
          }
          angleRef.current = angle

          // Once the server has answered, plan a deceleration that is velocity-continuous
          // and lands exactly on the winner under the pointer.
          if ((t >= m.Tw + m.Ta || m.skip) && (m.result || m.failed)) {
            const v = Math.max(m.speed, 1)
            const N2 = m.pool.length
            const s = TAU / N2
            const w = m.result ? m.pool.findIndex(p => p.id === m.result!.winner.id) : -1
            if (m.result && w < 0) m.failed = 'The class list changed. Close and reopen the wheel.'
            if (m.failed || w < 0) {
              const T = 1
              m.decel = { t1: t, a1: angle, delta: (v * T) / m.n, T }
            } else {
              m.winnerIdx = w
              const frac = ((m.result!.animationSeed >>> 8) % 1000) / 1000
              const u = s * (0.5 + 0.2 * frac) // how far past the segment's leading divider the pointer rests
              const targetMod = mod(-(w * s + u), TAU)
              const Tdes = Math.max(m.minDecel, m.durationS - t)
              const want = (v * Tdes) / m.n
              const base = mod(targetMod - angle, TAU)
              const k = Math.max(1, Math.round((want - base) / TAU))
              const delta = base + k * TAU
              m.decel = { t1: t, a1: angle, delta, T: (m.n * delta) / v }
            }
            m.omega0 = v
          }
        }
      }

      const angle = angleRef.current
      if (rotorRef.current) rotorRef.current.style.transform = `rotate(${angle}rad)`

      const s = segRef.current
      const dA = angle - prevAngleRef.current
      prevAngleRef.current = angle

      // Click each time a peg passes the flapper
      const idx = Math.floor(angle / s)
      if (idx !== lastTickIdxRef.current) {
        lastTickIdxRef.current = idx
        if (now - lastTickTimeRef.current > 28) {
          lastTickTimeRef.current = now
          playTickSound(audioRef, soundRef.current, Math.min(1, Math.abs(dA) / Math.max(dt, 0.001) / 22))
        }
      }

      // Flapper: damped spring, pushed aside by whichever peg it is touching
      const f = flapRef.current
      const c = Math.min(0.075, 0.42 * s)
      const thMax = Math.min(0.42, 4.7 * c)
      const h = dt / 4
      for (let k = 0; k < 4; k++) {
        f.vel += (-FLAP_K * f.theta - FLAP_B * f.vel) * h
        f.theta += f.vel * h
      }
      const q = mod(angle, s)
      let contact = false
      let ct = 0
      if (dA >= 0) {
        const dist = s - q
        if (dist < c) {
          contact = true
          ct = -thMax * (1 - dist / c)
          if (f.theta > ct) { f.theta = ct; if (f.vel > 0) f.vel = 0 }
        }
      } else {
        const dist = q
        if (dist < c) {
          contact = true
          ct = thMax * (1 - dist / c)
          if (f.theta < ct) { f.theta = ct; if (f.vel < 0) f.vel = 0 }
        }
      }
      const settled = Math.abs(f.vel) < 0.02 && Math.abs(f.theta - (contact ? ct : 0)) < 0.002
      if (settled && !contact) { f.theta = 0; f.vel = 0 }
      if (flapperRef.current) flapperRef.current.style.transform = `rotate(${f.theta}rad)`

      // Bulbs: chase while spinning, alternate on the win, steady otherwise
      let busy = false
      let on: (i: number) => boolean
      if (m) {
        busy = true
        bulbPhaseRef.current += dt * Math.min(12, 3 + m.speed * 0.4)
        const st = Math.floor(bulbPhaseRef.current)
        on = i => mod(i - st, 3) === 0
      } else if (now < celebrateUntilRef.current) {
        busy = true
        const k = Math.floor(now / 170) % 2
        on = i => i % 2 === k
      } else {
        on = () => true
      }
      for (let i = 0; i < BULBS; i++) {
        const el = bulbRefs.current[i]
        if (!el) continue
        const v = on(i) ? '1' : '0'
        if (el.dataset.on !== v) el.dataset.on = v
      }

      if (motionRef.current || !settled || busy) {
        loopRef.current = requestAnimationFrame(tick)
      } else {
        loopRef.current = 0
        lastFrameRef.current = 0
      }
    }

    loopRef.current = requestAnimationFrame(tick)
  }, [finishSpin])

  // ── Static layers: drawn once per size / pool change, never per frame ───────
  useEffect(() => {
    if (!D) return
    const dpr = window.devicePixelRatio || 1
    const scale = Math.min(dpr * (dpr < 2 ? 1.25 : 1), 2600 / D)
    drawBase(baseRef.current, D, scale)
    drawFlapper(flapperRef.current, D, scale)
    drawHub(hubCanvasRef.current, 2 * G.hub * (D / 2), scale)
  }, [D, fontsReady])

  useEffect(() => {
    if (!D) return
    const dpr = window.devicePixelRatio || 1
    const scale = Math.min(dpr * (dpr < 2 ? 1.25 : 1), 2600 / D)
    drawRotor(rotorCanvasRef.current, D, scale, activePool, labelMode)
    segRef.current = TAU / Math.max(1, activePool.length)
    lastTickIdxRef.current = Math.floor(angleRef.current / segRef.current)
    if (rotorRef.current) rotorRef.current.style.transform = `rotate(${angleRef.current}rad)`
    ensureLoop()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [D, poolKey, fontsReady, labelMode])

  // ── Build final session payload (called once when session ends) ────────────
  const buildSessionPayload = useCallback((): SaveWheelSessionPayload => {
    const spins = spinsRef.current.map((s) => ({
      winnerStudentId: s.winner.id,
      candidateIds: s.candidateIds,
      weightsSnapshot: s.weightsSnapshot,
      outcomeTag: s.outcomeTag,
      createdAt: s.createdAt,
    }))

    const weightUpdates = smartTouchedRef.current
      ? poolRef.current.map((s) => ({
          studentId: s.id,
          weight: weightsMapRef.current.get(s.id) ?? W0,
          pickDelta: pickDeltaRef.current.get(s.id) ?? 0,
          lastPickedAt: lastPickedAtRef.current.get(s.id) ?? null,
        }))
      : []

    return {
      periodId: periodIdRef.current,
      fairnessMode: fairnessRef.current,
      startedAt: startedAtRef.current || new Date().toISOString(),
      spins,
      weightUpdates,
    }
  }, [])

  // ── Spin (runs 100% locally in-memory — zero DB calls at spin time) ─────────
  const handleSpin = useCallback(() => {
    if (phaseRef.current === 'spinning') return
    if (activePool.length < 2) {
      showToast('At least 2 present students are needed to spin', 'error')
      return
    }
    ensureAudioCtx(audioRef)
    setShowWinnerPopup(false)
    setWinnerTag(null)
    setWinnerIdx(null)
    phaseRef.current = 'spinning'
    setPhase('spinning')

    // Snapshot pre-spin weights so Undo restores instantaneously in memory
    const preWeights = new Map(weightsMapRef.current)
    const prePickDelta = new Map(pickDeltaRef.current)
    const preLastPickedAt = new Map(lastPickedAtRef.current)
    const preSmartTouched = smartTouchedRef.current

    // Determine eligible candidates for this spin
    let candidates = activePool
    if (fairnessMode === 'roundrobin') {
      const roundSet = new Set<number>()
      for (const s of spinsRef.current) {
        roundSet.add(s.winner.id)
        if (activePool.every((st) => roundSet.has(st.id))) roundSet.clear()
      }
      const eligible = activePool.filter((s) => !roundSet.has(s.id))
      if (eligible.length > 0) candidates = eligible
    }

    // Compute weights + draw winner locally via crypto.getRandomValues
    const drawWeights =
      fairnessMode === 'smart'
        ? applySmallPoolCap(candidates.map((s) => weightsMapRef.current.get(s.id) ?? W0))
        : candidates.map(() => 1)

    const weightsSnapshot: Record<number, number> = {}
    candidates.forEach((s, i) => {
      weightsSnapshot[s.id] = drawWeights[i]
    })

    const pickedIdx = weightedRandomPick(drawWeights)
    const winner = candidates[pickedIdx]
    const animationSeed = randomSeed32()
    const nowIso = new Date().toISOString()
    const spinNo = spinsRef.current.length + 1

    // Apply Smart Fair weight penalty/recovery in memory
    if (fairnessMode === 'smart') {
      smartTouchedRef.current = true
      for (const s of pool) {
        const cur = weightsMapRef.current.get(s.id) ?? W0
        const isWinner = s.id === winner.id
        const next = isWinner ? Math.max(W_MIN, cur * P) : Math.min(W0, cur + (W0 - cur) * RECOVERY_RATE)
        weightsMapRef.current.set(s.id, next)
        if (isWinner) {
          pickDeltaRef.current.set(s.id, (pickDeltaRef.current.get(s.id) ?? 0) + 1)
          lastPickedAtRef.current.set(s.id, nowIso)
        }
      }
    }

    spinsRef.current.push({
      spinNo,
      winner,
      candidateIds: candidates.map((c) => c.id),
      weightsSnapshot,
      outcomeTag: null,
      createdAt: nowIso,
      preWeights,
      prePickDelta,
      preLastPickedAt,
      preSmartTouched,
    })
    setSpinCount(spinsRef.current.length)

    const reduced = reducedRef.current
    const m: Motion = {
      t0: performance.now(),
      start: angleRef.current,
      W: reduced ? 0 : 0.06,
      Tw: reduced ? 0 : 0.18,
      Ta: reduced ? 0.15 : 0.35,
      omega0: reduced ? 12 : 24,
      n: reduced ? 2 : 3.2,
      durationS: reduced ? 1.2 : spinDuration / 1000,
      minDecel: reduced ? 0.8 : 2,
      decel: null,
      result: { winner, animationSeed, spinNo },
      failed: null,
      skip: false,
      speed: 0,
      pool: activePool,
      winnerIdx: -1,
    }
    motionRef.current = m
    ensureLoop()
  }, [activePool, ensureLoop, fairnessMode, pool, showToast, spinDuration])

  const handleUndo = useCallback(() => {
    const popped = spinsRef.current.pop()
    if (!popped) return
    weightsMapRef.current = popped.preWeights
    pickDeltaRef.current = popped.prePickDelta
    lastPickedAtRef.current = popped.preLastPickedAt
    smartTouchedRef.current = popped.preSmartTouched
    setSpinCount(spinsRef.current.length)
    toastRef.current('Pick undone — fairness weights restored', 'info')
    setLastWinner(null)
    setShowWinnerPopup(false)
    setWinnerIdx(null)
    setWinnerTag(null)
    if (phaseRef.current === 'result') {
      phaseRef.current = 'idle'
      setPhase('idle')
    }
  }, [])

  const handleOutcomeTag = useCallback((tag: string) => {
    const last = spinsRef.current[spinsRef.current.length - 1]
    if (!last) return
    const next = last.outcomeTag === tag ? null : tag
    last.outcomeTag = next
    setWinnerTag(next)
  }, [])

  const handleClose = useCallback(async () => {
    if (saving) return
    cancelAnimationFrame(loopRef.current)
    loopRef.current = 0
    motionRef.current = null
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})

    if (spinsRef.current.length > 0 && !savedRef.current) {
      savedRef.current = true
      setSaving(true)
      try {
        const res = await saveWheelSession(buildSessionPayload())
        if ('error' in res && res.error) {
          toastRef.current(res.error, 'error')
        }
      } catch {
        toastRef.current('Could not save wheel history', 'error')
      } finally {
        setSaving(false)
      }
    }
    syncChannelRef.current?.send({ type: 'broadcast', event: 'ended', payload: {} }).catch(() => {})
    onClose()
  }, [buildSessionPayload, onClose, saving])

  // ── Phone remote sync (Realtime Broadcast + Presence) ───────────────────────
  useEffect(() => {
    let active = true
    const supabase = createClient()
    Promise.all([
      supabase.auth.getUser(),
      supabase
        .from('periods')
        .select('classes(class_name), subjects(subject_name)')
        .eq('id', periodId)
        .single(),
    ])
      .then(([{ data: { user } }, { data: period }]) => {
        if (!active || !user) return
        const p = period as any
        const cls = p?.classes?.class_name ?? 'Class'
        const subj = p?.subjects?.subject_name ?? null
        setSyncIdentity({
          userId: user.id,
          periodLabel: subj ? `${cls} · ${subj}` : cls,
        })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [periodId])

  const buildRemoteState = useCallback((): WheelRemoteState => {
    const wColor = winnerIdx !== null ? PALETTE[colorIndex(winnerIdx, N)] : null
    return {
      phase,
      activeCount: N,
      spinCount,
      lastSpinNo,
      lastWinner,
      winnerColor: wColor,
      winnerTag,
      showWinnerPopup,
      fairnessMode,
      spinDuration,
      soundOn,
      saving,
      periodLabel: syncIdentity?.periodLabel,
    }
  }, [
    N,
    fairnessMode,
    lastSpinNo,
    lastWinner,
    phase,
    saving,
    showWinnerPopup,
    soundOn,
    spinCount,
    spinDuration,
    syncIdentity?.periodLabel,
    winnerIdx,
    winnerTag,
  ])

  const handleRemoteCommand = useCallback(
    (cmd: WheelRemoteCommand) => {
      if (!cmd || typeof cmd.action !== 'string') return
      switch (cmd.action) {
        case 'spin':
          handleSpin()
          break
        case 'skip':
          if (motionRef.current) motionRef.current.skip = true
          break
        case 'outcome':
          handleOutcomeTag(cmd.tag)
          break
        case 'undo':
          handleUndo()
          break
        case 'dismiss':
          setShowWinnerPopup(false)
          break
        case 'show_result':
          setShowWinnerPopup(true)
          break
        case 'set_mode':
          setFairnessMode(cmd.mode)
          break
        case 'set_duration':
          setSpinDuration(Math.min(10000, Math.max(3000, cmd.duration)))
          break
        case 'set_sound':
          setSoundOn(Boolean(cmd.soundOn))
          break
        case 'close_wheel':
          handleClose()
          break
      }
    },
    [handleClose, handleOutcomeTag, handleSpin, handleUndo]
  )

  const latestStateRef = useRef(buildRemoteState)
  const remoteCmdRef = useRef(handleRemoteCommand)
  useEffect(() => {
    latestStateRef.current = buildRemoteState
    remoteCmdRef.current = handleRemoteCommand
  }, [buildRemoteState, handleRemoteCommand])

  // Broadcast state whenever wheel state or settings update on projector
  useEffect(() => {
    if (viewRole !== 'projector' || !syncChannelRef.current) return
    syncChannelRef.current
      .send({ type: 'broadcast', event: 'state', payload: buildRemoteState() })
      .catch(() => {})
  }, [buildRemoteState, viewRole])

  // Subscribe to session sync + discovery channels while acting as projector
  useEffect(() => {
    if (!syncIdentity || viewRole !== 'projector') return
    const supabase = createClient()

    const syncChannel = supabase.channel(syncChannelName(syncIdentity.userId, periodId), {
      config: {
        broadcast: { self: false },
        presence: { key: instanceId },
      },
    })
    syncChannelRef.current = syncChannel

    const handlePresenceSync = () => {
      const stateMap = syncChannel.presenceState() as Record<string, Record<string, unknown>[]>
      let remotes = 0
      for (const entries of Object.values(stateMap)) {
        for (const entry of entries) {
          if (entry.role === 'remote') remotes++
        }
      }
      setRemoteCount(remotes)
    }

    syncChannel
      .on('presence', { event: 'sync' }, handlePresenceSync)
      .on('broadcast', { event: 'hello' }, () => {
        syncChannel
          .send({ type: 'broadcast', event: 'state', payload: latestStateRef.current() })
          .catch(() => {})
      })
      .on('broadcast', { event: 'cmd' }, ({ payload }: { payload: unknown }) => {
        remoteCmdRef.current(payload as WheelRemoteCommand)
      })
      .subscribe(async (status: string) => {
        if (status === 'SUBSCRIBED') {
          await syncChannel.track({ role: 'projector', id: instanceId }).catch(() => {})
          syncChannel
            .send({ type: 'broadcast', event: 'state', payload: latestStateRef.current() })
            .catch(() => {})
        }
      })

    const discoveryChannel = supabase.channel(discoveryChannelName(syncIdentity.userId), {
      config: { presence: { key: `${periodId}-${instanceId}` } },
    })
    discoveryChannel.subscribe(async (status: string) => {
      if (status === 'SUBSCRIBED') {
        await discoveryChannel
          .track({
            periodId,
            periodLabel: syncIdentity.periodLabel,
            startedAt: startedAtRef.current || new Date().toISOString(),
          })
          .catch(() => {})
      }
    })

    return () => {
      syncChannelRef.current = null
      supabase.removeChannel(syncChannel)
      supabase.removeChannel(discoveryChannel)
    }
  }, [instanceId, periodId, syncIdentity, viewRole])

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {})
    else document.exitFullscreen().catch(() => {})
  }

  // ── Keyboard ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (motionRef.current) { motionRef.current.skip = true; return }
        if (showRemoteModal) { setShowRemoteModal(false); return }
        if (showSettings) { setShowSettings(false); return }
        if (showWinnerPopup) { setShowWinnerPopup(false); return }
        return
      }
      if (showRemoteModal || showSettings || showWinnerPopup) return
      if (e.key === ' ' || e.key === 'Enter' || e.key === 'PageDown') {
        e.preventDefault()
        handleSpin()
      } else if (e.key === 'f' || e.key === 'F') {
        toggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showRemoteModal, showSettings, showWinnerPopup, handleSpin])

  // ── Confetti: paper pieces drifting down, not an explosion ──────────────────
  useEffect(() => {
    if (!showWinnerPopup || reducedMotion) return
    const canvas = confettiRef.current
    if (!canvas) return
    const W = window.innerWidth, H = window.innerHeight
    const ctx = setupCanvas(canvas, W, H, Math.min(2, window.devicePixelRatio || 1))
    if (!ctx) return
    const pieces = Array.from({ length: 110 }, () => ({
      x: Math.random() * W,
      y: -Math.random() * H * 0.5 - 20,
      vx: (Math.random() - 0.5) * 1.2,
      vy: 1.6 + Math.random() * 2.4,
      w: 6 + Math.random() * 6,
      color: PALETTE[Math.floor(Math.random() * PALETTE.length)],
      rot: Math.random() * TAU,
      vr: (Math.random() - 0.5) * 0.08,
      ph: Math.random() * TAU,
    }))
    let raf = 0
    const start = performance.now()
    const draw = (now: number) => {
      ctx.clearRect(0, 0, W, H)
      let alive = false
      for (const p of pieces) {
        p.ph += 0.07
        p.x += p.vx + Math.sin(p.ph) * 0.6
        p.y += p.vy
        p.rot += p.vr
        if (p.y < H + 20) alive = true
        ctx.save()
        ctx.translate(p.x, p.y)
        ctx.rotate(p.rot)
        ctx.scale(1, Math.cos(p.ph * 1.3))
        ctx.fillStyle = p.color
        ctx.fillRect(-p.w / 2, -p.w * 0.22, p.w, p.w * 0.44)
        ctx.restore()
      }
      if (alive && now - start < 7000) raf = requestAnimationFrame(draw)
      else ctx.clearRect(0, 0, W, H)
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [showWinnerPopup, reducedMotion])

  // ── Persist session if tab closes or route navigates away without Close ────
  useEffect(() => {
    const flushViaBeacon = () => {
      if (savedRef.current || spinsRef.current.length === 0) return
      savedRef.current = true
      const json = JSON.stringify(buildSessionPayload())
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        navigator.sendBeacon('/api/wheel/save', new Blob([json], { type: 'application/json' }))
      } else {
        fetch('/api/wheel/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: json,
          keepalive: true,
        }).catch(() => {})
      }
    }
    window.addEventListener('pagehide', flushViaBeacon)
    return () => {
      window.removeEventListener('pagehide', flushViaBeacon)
      flushViaBeacon()
    }
  }, [buildSessionPayload])

  // ── Cleanup animation + audio + fullscreen on unmount ───────────────────────
  useEffect(() => () => {
    cancelAnimationFrame(loopRef.current)
    loopRef.current = 0
    audioRef.current?.ctx.close().catch(() => {})
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  }, [])

  // ── Render ──────────────────────────────────────────────────────────────────
  if (viewRole === 'remote') {
    if (!syncIdentity) {
      return (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Phone Remote"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            display: 'grid',
            placeItems: 'center',
            background: '#0a0a0b',
            color: 'rgba(255,255,255,0.7)',
            fontSize: 14,
            fontFamily: 'Inter,-apple-system,system-ui,sans-serif',
          }}
        >
          Connecting phone remote…
        </div>
      )
    }
    return (
      <WheelRemote
        periodId={periodId}
        userId={syncIdentity.userId}
        initialLabel={syncIdentity.periodLabel}
        onClose={onClose}
        onSwitchToProjector={() => setViewRole('projector')}
      />
    )
  }

  const R = D / 2
  const hubSize = 2 * G.hub * R
  const flapW = 0.16 * R
  const flapH = 0.27 * R
  const pivotY = 0.06 * R
  const sAngle = TAU / Math.max(1, N)
  const winnerColor = winnerIdx !== null ? PALETTE[colorIndex(winnerIdx, N)] : '#d2d2d7'
  const modeHelp = MODES.find(m => m.mode === fairnessMode)?.help ?? ''

  return (
    <div className="fw-root" role="dialog" aria-modal="true" aria-label="Fortune Wheel">
      <style>{CSS}</style>

      {/* ── Top bar (overlay — takes no space from the wheel) ── */}
      <div className="fw-bar">
        <div className="fw-bar-left">
          <span className="fw-title">Fortune Wheel</span>
          <span className="fw-sub">
            {N} {N === 1 ? 'student' : 'students'}
          </span>
        </div>
        <div className="fw-bar-right">
          <button
            className="fw-ghost fw-remote-pill"
            onClick={() => {
              setCopiedLink(false)
              setShowRemoteModal(true)
            }}
          >
            <span className="fw-r-dot" data-on={remoteCount > 0 ? '1' : '0'} />
            <span>{remoteCount > 0 ? `Remote · ${remoteCount}` : 'Phone remote'}</span>
          </button>
          <button className="fw-ghost" onClick={() => setShowSettings(true)} disabled={phase === 'spinning'}>
            Modify wheel
          </button>
          <button className="fw-icon" onClick={toggleFullscreen} aria-label={fullscreen ? 'Exit full screen' : 'Full screen'} title="Full screen (F)">
            <svg width="16" height="16" fill="none" viewBox="0 0 24 24" strokeWidth={1.6} stroke="currentColor">
              {fullscreen
                ? <path strokeLinecap="round" strokeLinejoin="round" d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
                : <path strokeLinecap="round" strokeLinejoin="round" d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />}
            </svg>
          </button>
          <button className="fw-icon" onClick={handleClose} disabled={saving} aria-label="Close wheel" title={saving ? 'Saving session…' : 'Save & close'}>
            <svg width="16" height="16" fill="none" viewBox="0 0 24 24" strokeWidth={1.6} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </div>

      {/* ── Stage ── */}
      <div ref={stageRef} className="fw-stage">
        {D > 0 && (
          <div className="fw-wheel" style={{ width: D, height: D, '--u': `${D / 100}px` } as CSSProperties}>
            <div className="fw-shadow" />
            <canvas ref={baseRef} className="fw-fill" style={{ width: D, height: D }} />

            <div ref={rotorRef} className="fw-rotor">
              <canvas ref={rotorCanvasRef} style={{ width: D, height: D, display: 'block' }} />
              {winnerIdx !== null && N > 1 && (
                <svg className="fw-fill fw-fade" viewBox="-1 -1 2 2" aria-hidden="true">
                  <path
                    d={wedgePath(winnerIdx * sAngle - Math.PI / 2 + sAngle, winnerIdx * sAngle - Math.PI / 2 + TAU, G.panel)}
                    fill="rgba(0,0,0,0.38)"
                  />
                  <path
                    d={wedgePath(winnerIdx * sAngle - Math.PI / 2, winnerIdx * sAngle - Math.PI / 2 + sAngle, G.panel)}
                    fill="rgba(255,255,255,0.10)"
                    stroke="#ffffff"
                    strokeWidth={0.007}
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </div>

            <div className="fw-gloss" />

            {Array.from({ length: BULBS }, (_, i) => {
              const a = -Math.PI / 2 + ((i + 0.5) / BULBS) * TAU
              const size = 2.4 // % of D
              return (
                <div
                  key={i}
                  ref={el => { bulbRefs.current[i] = el }}
                  className="fw-bulb"
                  data-on="1"
                  style={{
                    width: `${size}%`,
                    height: `${size}%`,
                    left: `${50 + 50 * G.bulb * Math.cos(a) - size / 2}%`,
                    top: `${50 + 50 * G.bulb * Math.sin(a) - size / 2}%`,
                  }}
                />
              )
            })}

            <canvas
              ref={flapperRef}
              className="fw-flapper"
              style={{
                width: flapW,
                height: flapH,
                left: R - flapW / 2,
                top: R - G.pivot * R - pivotY,
                transformOrigin: `${flapW / 2}px ${pivotY}px`,
              }}
            />

            <button
              className="fw-hub"
              style={{ width: hubSize, height: hubSize, left: R - hubSize / 2, top: R - hubSize / 2 }}
              onClick={handleSpin}
              disabled={!canSpin}
              aria-label="Spin the wheel"
            >
              <canvas ref={hubCanvasRef} style={{ width: hubSize, height: hubSize, display: 'block' }} />
            </button>
          </div>
        )}
      </div>

      {/* ── Controls ── */}
      <div className="fw-controls">
        <button className="fw-primary" onClick={handleSpin} disabled={!canSpin}>
          {phase === 'spinning' ? 'Spinning…' : phase === 'result' ? 'Spin again' : 'Spin'}
        </button>
        <div className="fw-hint">
          {N < 2 ? (
            N === 0 ? 'No students are marked present for this period.' : 'At least 2 present students are needed to spin.'
          ) : phase === 'spinning' ? (
            <>Press <kbd className="fw-kbd">Esc</kbd> to skip to the result</>
          ) : phase === 'result' && !showWinnerPopup && lastWinner ? (
            <button className="fw-link" onClick={() => setShowWinnerPopup(true)}>Show result</button>
          ) : (
            <>Press <kbd className="fw-kbd">Space</kbd> to spin · <kbd className="fw-kbd">F</kbd> for full screen</>
          )}
        </div>
        <p className="fw-credit">If It Works, Thank Yash</p>
      </div>

      {/* ── Winner ── */}
      {showWinnerPopup && lastWinner && (
        <div className="fw-overlay" onClick={() => setShowWinnerPopup(false)}>
          <canvas ref={confettiRef} className="fw-confetti" />
          <div
            className="fw-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="fw-winner-roll"
            onClick={e => e.stopPropagation()}
          >
            <button className="fw-close" onClick={() => setShowWinnerPopup(false)} aria-label="Close">
              <svg width="14" height="14" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>

            <p className="fw-eyebrow">Spin {lastSpinNo}</p>
            <div className="fw-roll-row">
              <span className="fw-swatch" style={{ background: winnerColor }} />
              <p id="fw-winner-roll" className="fw-roll">{lastWinner.roll_number}</p>
            </div>
            <p className="fw-name">{lastWinner.name}</p>

            <p className="fw-section">Outcome</p>
            <div className="fw-chips">
              {OUTCOME_TAGS.map(tag => (
                <button
                  key={tag}
                  className="fw-chip"
                  aria-pressed={winnerTag === tag}
                  onClick={() => handleOutcomeTag(tag)}
                >
                  {tag}
                </button>
              ))}
            </div>

            <div className="fw-actions">
              <button className="fw-btn-primary" onClick={handleSpin} disabled={N < 2}>Spin again</button>
              <button className="fw-btn-secondary" onClick={handleUndo}>Undo</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Modify wheel ── */}
      {showSettings && (
        <div className="fw-overlay" onClick={() => setShowSettings(false)}>
          <div className="fw-sheet" role="dialog" aria-modal="true" aria-labelledby="fw-settings-title" onClick={e => e.stopPropagation()}>
            <div className="fw-row">
              <h2 id="fw-settings-title">Modify wheel</h2>
              <button className="fw-icon" onClick={() => setShowSettings(false)} aria-label="Close">
                <svg width="16" height="16" fill="none" viewBox="0 0 24 24" strokeWidth={1.6} stroke="currentColor">
                  <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>

            <div className="fw-block">
              <p className="fw-label">Selection</p>
              <div className="fw-seg" role="radiogroup" aria-label="Selection mode">
                {MODES.map(m => (
                  <button key={m.mode} role="radio" aria-checked={fairnessMode === m.mode} onClick={() => setFairnessMode(m.mode)}>
                    {m.label}
                  </button>
                ))}
              </div>
              <p className="fw-help">{modeHelp}</p>
            </div>

            <div className="fw-divider" />

            <div className="fw-block">
              <div className="fw-row">
                <p className="fw-label">Spin length</p>
                <span className="fw-value">{(spinDuration / 1000).toFixed(1)} s</span>
              </div>
              <input
                type="range"
                className="fw-range"
                min={3000}
                max={10000}
                step={500}
                value={spinDuration}
                onChange={e => setSpinDuration(Number(e.target.value))}
                aria-label="Spin length in seconds"
              />
            </div>

            <div className="fw-divider" />

            <div className="fw-row">
              <p className="fw-label">Sound</p>
              <button
                className="fw-switch"
                role="switch"
                aria-checked={soundOn}
                aria-label="Sound"
                onClick={() => setSoundOn(v => !v)}
              />
            </div>

            <div className="fw-divider" />

            <div className="fw-block">
              <p className="fw-label">Wheel labels</p>
              <div className="fw-seg" role="radiogroup" aria-label="Label mode">
                <button
                  role="radio"
                  aria-checked={labelMode === 'roll'}
                  onClick={() => setLabelMode('roll')}
                >
                  Roll no.
                </button>
                <button
                  role="radio"
                  aria-checked={labelMode === 'firstName'}
                  onClick={() => setLabelMode('firstName')}
                >
                  First name
                </button>
              </div>
              <p className="fw-help">
                {labelMode === 'firstName'
                  ? 'Each segment shows the student\'s first name. Font auto-fits to the slice.'
                  : 'Each segment shows the roll number.'}
              </p>
            </div>

            <p className="fw-foot">
              Winners are drawn using a cryptographically secure, weighted selection and saved to history when this session closes.
            </p>

            <button className="fw-btn-primary fw-done" onClick={() => setShowSettings(false)}>Done</button>
          </div>
        </div>
      )}

      {/* ── Phone remote modal ── */}
      {showRemoteModal && (
        <div className="fw-overlay" onClick={() => setShowRemoteModal(false)}>
          <div className="fw-sheet" role="dialog" aria-modal="true" aria-labelledby="fw-remote-title" onClick={e => e.stopPropagation()}>
            <div className="fw-row">
              <h2 id="fw-remote-title">Phone remote</h2>
              <button className="fw-icon" onClick={() => setShowRemoteModal(false)} aria-label="Close">
                <svg width="16" height="16" fill="none" viewBox="0 0 24 24" strokeWidth={1.6} stroke="currentColor">
                  <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>

            <div className="fw-block">
              <div className="fw-remote-status">
                <span className="fw-r-dot" data-on={remoteCount > 0 ? '1' : '0'} />
                <span>{remoteCount > 0 ? `${remoteCount} phone connected` : 'Waiting for phone…'}</span>
              </div>
              <p className="fw-help" style={{ marginTop: 10 }}>
                Sign in with the same account on your phone and open this attendance period → <strong>Spin the Wheel</strong> (small screens open in Remote mode automatically), or open this direct link on your phone:
              </p>
              <div className="fw-url-row">
                <code className="fw-url-code">/dashboard/wheel-remote/{periodId}</code>
                <button
                  type="button"
                  className="fw-url-copy"
                  onClick={() => {
                    const url = `${window.location.origin}/dashboard/wheel-remote/${periodId}`
                    navigator.clipboard?.writeText(url).catch(() => {})
                    setCopiedLink(true)
                  }}
                >
                  {copiedLink ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <button className="fw-btn-primary fw-done" onClick={() => setShowRemoteModal(false)}>Done</button>
          </div>
        </div>
      )}

      <div aria-live="assertive" aria-atomic="true" className="sr-only">
        {showWinnerPopup && lastWinner && `Selected: ${lastWinner.name}, roll number ${lastWinner.roll_number}`}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Scoped styles (all classes prefixed fw- to avoid collisions)
// ─────────────────────────────────────────────────────────────────────────────

const CSS = `
.fw-root{position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;
  background:radial-gradient(ellipse 60% 65% at 50% 46%,#262629 0%,#141416 55%,#0a0a0b 100%);
  color:#f5f5f7;font-family:Inter,-apple-system,system-ui,sans-serif;-webkit-font-smoothing:antialiased;user-select:none}
.fw-root button{cursor:pointer}
.fw-root button:disabled{cursor:default}
.fw-root button:focus-visible{outline:2px solid #0071e3;outline-offset:2px}

.fw-bar{position:absolute;top:0;left:0;right:0;z-index:5;display:flex;align-items:center;justify-content:space-between;padding:14px 18px;pointer-events:none}
.fw-bar>*{pointer-events:auto}
.fw-bar-left{display:flex;align-items:baseline;gap:10px}
.fw-bar-right{display:flex;align-items:center;gap:6px}
.fw-title{font-size:13px;font-weight:600;letter-spacing:-.01em;color:rgba(255,255,255,.88)}
.fw-sub{font-size:12px;color:rgba(255,255,255,.42)}
.fw-ghost{height:30px;padding:0 12px;border-radius:8px;font-size:13px;font-weight:500;color:rgba(255,255,255,.8);
  background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);transition:background .15s,color .15s}
.fw-ghost:hover:not(:disabled){background:rgba(255,255,255,.12);color:#fff}
.fw-ghost:disabled{opacity:.4}
.fw-remote-pill{display:inline-flex;align-items:center;gap:7px}
.fw-r-dot{width:7px;height:7px;border-radius:50%;background:rgba(255,255,255,.32);flex-shrink:0}
.fw-r-dot[data-on="1"]{background:#30d158;box-shadow:0 0 8px rgba(48,209,88,.65)}
.fw-remote-status{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;color:#fff;padding:10px 12px;
  border-radius:10px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08)}
.fw-url-row{display:flex;align-items:center;gap:8px;margin-top:12px;padding:6px 6px 6px 10px;border-radius:10px;
  background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.1)}
.fw-url-code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:rgba(255,255,255,.78)}
.fw-url-copy{height:28px;padding:0 12px;border-radius:7px;background:#0066cc;color:#fff;font-size:12px;font-weight:600;flex-shrink:0}
.fw-icon{width:30px;height:30px;display:grid;place-items:center;border-radius:8px;color:rgba(255,255,255,.6);transition:background .15s,color .15s}
.fw-icon:hover{background:rgba(255,255,255,.08);color:#fff}

.fw-stage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding-top:30px}
.fw-wheel{position:relative;flex-shrink:0}
.fw-fill{position:absolute;inset:0;width:100%;height:100%}
.fw-shadow{position:absolute;inset:0.5%;border-radius:50%;
  box-shadow:0 calc(var(--u)*3.4) calc(var(--u)*7) rgba(0,0,0,.6),0 calc(var(--u)*.8) calc(var(--u)*2) rgba(0,0,0,.45)}
.fw-rotor{position:absolute;inset:0;transform-origin:50% 50%;will-change:transform}
.fw-gloss{position:absolute;inset:7.1%;border-radius:50%;pointer-events:none;
  background:
    radial-gradient(ellipse 62% 48% at 30% 18%,rgba(255,255,255,.22) 0%,rgba(255,255,255,.07) 45%,rgba(255,255,255,0) 72%),
    radial-gradient(ellipse 40% 30% at 74% 86%,rgba(255,255,255,.05) 0%,rgba(255,255,255,0) 70%),
    linear-gradient(150deg,rgba(255,255,255,.05) 0%,rgba(0,0,0,0) 40%,rgba(0,0,0,.2) 100%);
  box-shadow:inset 0 calc(var(--u)*.6) calc(var(--u)*2) rgba(0,0,0,.55),inset 0 0 0 1px rgba(0,0,0,.4)}
.fw-bulb{position:absolute;border-radius:50%;pointer-events:none;
  background:radial-gradient(circle at 38% 34%,#6e5a40 0%,#3d2f1f 55%,#1d160e 100%);
  box-shadow:inset 0 0 calc(var(--u)*.25) rgba(0,0,0,.7)}
.fw-bulb::after{content:'';position:absolute;inset:0;border-radius:50%;opacity:0;transition:opacity 90ms linear;
  background:radial-gradient(circle at 38% 34%,#fffdf5 0%,#ffe7ad 28%,#f6b84f 68%,#b97a22 100%);
  box-shadow:0 0 calc(var(--u)*1) rgba(255,200,120,.75),0 0 calc(var(--u)*2.6) rgba(255,170,70,.28)}
.fw-bulb[data-on="1"]::after{opacity:1}
.fw-flapper{position:absolute;pointer-events:none;will-change:transform}
.fw-hub{position:absolute;padding:0;border:0;border-radius:50%;background:none;transition:transform .12s ease}
.fw-hub:active:not(:disabled){transform:scale(.97)}
.fw-fade{animation:fw-fade .35s ease-out}

.fw-controls{flex-shrink:0;display:flex;flex-direction:column;align-items:center;gap:8px;padding:12px 0 16px}
.fw-primary{min-width:168px;height:44px;padding:0 28px;border-radius:9999px;background:#0066cc;color:#fff;
  font-size:15px;font-weight:600;letter-spacing:-.01em;transition:background .15s,transform .1s}
.fw-primary:hover:not(:disabled){background:#0071e3}
.fw-primary:active:not(:disabled){transform:scale(.98)}
.fw-primary:disabled{background:rgba(255,255,255,.08);color:rgba(255,255,255,.45)}
.fw-hint{min-height:18px;font-size:12px;color:rgba(255,255,255,.36)}
.fw-credit{font-size:11px;letter-spacing:.01em;color:rgba(255,255,255,.26)}
.fw-kbd{display:inline-block;padding:1px 6px;margin:0 3px;border-radius:5px;border:1px solid rgba(255,255,255,.14);
  font-family:inherit;font-size:11px;color:rgba(255,255,255,.6)}
.fw-link{font-size:13px;color:#2997ff;background:none;padding:0}
.fw-link:hover{text-decoration:underline}

.fw-overlay{position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;padding:16px;
  background:rgba(0,0,0,.5);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);animation:fw-fade .2s ease-out}
.fw-confetti{position:fixed;inset:0;width:100%;height:100%;pointer-events:none}
.fw-card{position:relative;width:100%;max-width:420px;padding:28px;border-radius:18px;background:#fff;color:#1d1d1f;
  box-shadow:0 24px 70px rgba(0,0,0,.45);animation:fw-pop .28s cubic-bezier(.2,.8,.2,1)}
.fw-close{position:absolute;top:14px;right:14px;width:30px;height:30px;border-radius:50%;display:grid;place-items:center;
  color:#6e6e73;background:#f5f5f7;transition:background .15s}
.fw-close:hover{background:#e8e8ed}
.fw-eyebrow{font-size:13px;color:#6e6e73}
.fw-roll-row{display:flex;align-items:center;gap:14px;margin-top:10px}
.fw-swatch{width:14px;height:14px;border-radius:4px;flex-shrink:0;box-shadow:inset 0 0 0 1px rgba(0,0,0,.12)}
.fw-roll{font-size:64px;line-height:1;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.fw-name{margin-top:8px;font-size:21px;letter-spacing:-.01em;color:#1d1d1f}
.fw-section{margin:24px 0 10px;font-size:13px;font-weight:600}
.fw-chips{display:flex;flex-wrap:wrap;gap:8px}
.fw-chip{height:30px;padding:0 12px;border-radius:9999px;border:1px solid #d2d2d7;background:#fff;font-size:13px;color:#1d1d1f;
  transition:border-color .15s,background .15s,color .15s}
.fw-chip:hover{border-color:#86868b}
.fw-chip[aria-pressed="true"]{background:#1d1d1f;border-color:#1d1d1f;color:#fff}
.fw-actions{display:flex;gap:10px;margin-top:26px}
.fw-btn-primary{flex:1;height:44px;border-radius:9999px;background:#0066cc;color:#fff;font-size:15px;font-weight:600;transition:background .15s}
.fw-btn-primary:hover:not(:disabled){background:#0071e3}
.fw-btn-primary:disabled{opacity:.4}
.fw-btn-secondary{height:44px;padding:0 22px;border-radius:9999px;background:#f5f5f7;color:#1d1d1f;font-size:15px;font-weight:500;transition:background .15s}
.fw-btn-secondary:hover{background:#e8e8ed}

.fw-sheet{width:100%;max-width:400px;max-height:calc(100vh - 32px);overflow-y:auto;padding:22px 24px 24px;border-radius:18px;
  background:#1c1c1e;color:#f5f5f7;border:1px solid rgba(255,255,255,.08);box-shadow:0 30px 80px rgba(0,0,0,.6);
  animation:fw-pop .24s cubic-bezier(.2,.8,.2,1)}
.fw-sheet h2{font-size:17px;font-weight:600;letter-spacing:-.01em}
.fw-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.fw-block{margin-top:18px}
.fw-label{font-size:13px;font-weight:600;color:rgba(255,255,255,.92)}
.fw-value{font-size:13px;color:rgba(255,255,255,.55);font-variant-numeric:tabular-nums}
.fw-help{margin-top:8px;font-size:12px;line-height:1.45;color:rgba(255,255,255,.48)}
.fw-seg{display:grid;grid-template-columns:repeat(3,1fr);margin-top:10px;padding:2px;border-radius:9px;background:rgba(118,118,128,.24)}
.fw-seg button{height:30px;border-radius:7px;font-size:13px;font-weight:500;color:rgba(255,255,255,.85);transition:background .15s}
.fw-seg button[aria-checked="true"]{background:#636366;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.fw-range{width:100%;margin-top:12px;accent-color:#0071e3}
.fw-divider{height:1px;margin:18px 0 0;background:rgba(255,255,255,.08)}
.fw-divider+.fw-row{margin-top:18px}
.fw-switch{position:relative;width:51px;height:31px;flex-shrink:0;border-radius:9999px;background:rgba(120,120,128,.32);transition:background .2s}
.fw-switch[aria-checked="true"]{background:#0071e3}
.fw-switch::after{content:'';position:absolute;top:2px;left:2px;width:27px;height:27px;border-radius:50%;background:#fff;
  box-shadow:0 2px 4px rgba(0,0,0,.25);transition:transform .2s cubic-bezier(.2,.8,.2,1)}
.fw-switch[aria-checked="true"]::after{transform:translateX(20px)}
.fw-foot{margin-top:22px;font-size:12px;line-height:1.45;color:rgba(255,255,255,.4)}
.fw-done{width:100%;margin-top:18px}

@keyframes fw-fade{from{opacity:0}to{opacity:1}}
@keyframes fw-pop{from{opacity:0;transform:translateY(8px) scale(.97)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.fw-card,.fw-sheet,.fw-overlay,.fw-fade{animation:none}}
`
