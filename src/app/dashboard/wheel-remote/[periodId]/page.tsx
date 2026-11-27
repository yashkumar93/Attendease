import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getWheelSessionMeta } from '@/app/actions/wheel'
import { WheelRemote } from '@/components/ui/WheelRemote'

export default async function WheelRemotePeriodPage({
  params,
}: {
  params: Promise<{ periodId: string }>
}) {
  const { periodId: rawId } = await params
  const periodId = parseInt(rawId, 10)

  if (Number.isNaN(periodId) || periodId <= 0) {
    return (
      <div className="card p-8 text-center max-w-md mx-auto mt-10">
        <h1 className="text-lg font-semibold text-ink">Invalid period</h1>
        <p className="text-sm text-muted mt-1">That attendance period link is not valid.</p>
        <Link href="/dashboard/wheel-history" className="btn btn-primary btn-sm mt-5 inline-flex">
          Back to Wheel History
        </Link>
      </div>
    )
  }

  const meta = await getWheelSessionMeta(periodId)
  if ('error' in meta) {
    if (meta.error === 'Not authenticated') {
      redirect('/login')
    }
    return (
      <div className="card p-8 text-center max-w-md mx-auto mt-10">
        <h1 className="text-lg font-semibold text-ink">Period not found</h1>
        <p className="text-sm text-muted mt-1">{meta.error}</p>
        <Link href="/dashboard/wheel-history" className="btn btn-primary btn-sm mt-5 inline-flex">
          Back to Wheel History
        </Link>
      </div>
    )
  }

  return (
    <WheelRemote
      periodId={meta.periodId}
      userId={meta.userId}
      initialLabel={meta.label}
    />
  )
}
