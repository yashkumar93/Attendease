import { NextResponse } from 'next/server'
import { persistWheelSession } from '@/lib/wheel/saveSession'
import type { SaveWheelSessionPayload } from '@/lib/wheel/algorithm'

/**
 * POST /api/wheel/save
 * Beacon / keepalive fallback used when the teacher navigates away or closes
 * the tab while unsaved wheel spins are sitting in memory.
 */
export async function POST(request: Request) {
  try {
    const payload = (await request.json()) as SaveWheelSessionPayload
    const res = await persistWheelSession(payload)
    if ('error' in res) {
      return NextResponse.json({ error: res.error }, { status: res.status })
    }
    return NextResponse.json(res)
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
}
