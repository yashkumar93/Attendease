/**
 * Standalone layout for /dashboard/wheel/* — bypasses the dashboard sidebar
 * so the FortuneWheel fills the full screen.
 */
export default function WheelLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
