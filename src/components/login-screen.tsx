'use client'

import { TelegramLogin } from '@/components/telegram-login'

export function LoginScreen() {
  return (
    <div className="min-h-screen bg-background lg:grid lg:grid-cols-2">
      <section className="flex flex-col justify-center gap-2 border-b border-zinc-800 bg-[#0b0b0e] px-5 py-4 sm:gap-6 sm:px-6 sm:py-10 lg:border-b-0 lg:border-r lg:px-14">
        <span className="text-sm font-semibold tracking-[0.08em] text-zinc-100">
          ONYXBASE <span className="ml-2 rounded border border-emerald-400/30 bg-emerald-400/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">V10 SUPREME</span>
        </span>
        <h1 className="max-w-md text-lg font-semibold leading-snug tracking-tight text-zinc-100 sm:text-3xl sm:leading-tight lg:text-4xl">
          Your database lives in your own <span className="text-emerald-400">Saved Messages</span>.
        </h1>
        <p className="hidden max-w-md text-[15px] leading-relaxed text-zinc-400 sm:block">
          Key-value records and files, stored in your Telegram account over MTProto. No bot, no channel, no external database and no new password.
        </p>
      </section>
      <main className="flex items-center justify-center px-5 py-5 sm:px-6 sm:py-10">
        <div className="w-full max-w-sm space-y-5">
          <div>
            <h2 className="text-xl font-semibold text-zinc-100">Sign in with Telegram</h2>
            <p className="mt-1 text-sm text-zinc-500">
              Signing in authorizes this server to act on your Telegram account, so only use a deployment you trust. You can revoke it any time in Telegram → Settings → Devices.
            </p>
          </div>
          <TelegramLogin />
        </div>
      </main>
    </div>
  )
}
