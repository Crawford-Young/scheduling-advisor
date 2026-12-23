import { BrandCrest } from '@/components/layout/brand-mark'
import { LoginAmbient } from './login-ambient'

interface StepPageProps {
  readonly title: string
  readonly intro: React.ReactNode
  readonly children?: React.ReactNode
}

/** The one column every page between signing in and the app is laid out in. */
export function StepPage({ title, intro, children }: StepPageProps): React.JSX.Element {
  return (
    <main className="bg-background relative flex min-h-dvh flex-col items-center justify-center px-4">
      <LoginAmbient />
      <div className="relative flex w-full max-w-sm flex-col gap-6 py-12">
        <div className="flex flex-col items-center gap-3 text-center">
          <BrandCrest className="text-accent-text size-12" />
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-muted-foreground text-sm leading-relaxed break-words">{intro}</p>
        </div>
        {children}
      </div>
    </main>
  )
}
