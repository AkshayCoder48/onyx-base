'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import QRCode from 'qrcode'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useOnyxBase } from '@/lib/store'

const COUNTRIES = 'IN India 91|US United States 1|GB United Kingdom 44|AF Afghanistan 93|AE UAE 971|AR Argentina 54|AT Austria 43|AU Australia 61|BD Bangladesh 880|BE Belgium 32|BR Brazil 55|BY Belarus 375|CA Canada 1|CH Switzerland 41|CL Chile 56|CN China 86|CO Colombia 57|CZ Czechia 420|DE Germany 49|DK Denmark 45|DZ Algeria 213|EG Egypt 20|ES Spain 34|ET Ethiopia 251|FI Finland 358|FR France 33|GH Ghana 233|GR Greece 30|HK Hong Kong 852|HU Hungary 36|ID Indonesia 62|IE Ireland 353|IL Israel 972|IQ Iraq 964|IR Iran 98|IT Italy 39|JO Jordan 962|JP Japan 81|KE Kenya 254|KR South Korea 82|KW Kuwait 965|KZ Kazakhstan 7|LK Sri Lanka 94|MA Morocco 212|MX Mexico 52|MY Malaysia 60|NG Nigeria 234|NL Netherlands 31|NO Norway 47|NP Nepal 977|NZ New Zealand 64|OM Oman 968|PE Peru 51|PH Philippines 63|PK Pakistan 92|PL Poland 48|PT Portugal 351|QA Qatar 974|RO Romania 40|RS Serbia 381|RU Russia 7|SA Saudi Arabia 966|SE Sweden 46|SG Singapore 65|TH Thailand 66|TR Turkey 90|TW Taiwan 886|UA Ukraine 380|UZ Uzbekistan 998|VE Venezuela 58|VN Vietnam 84|YE Yemen 967|ZA South Africa 27'
  .split('|')
  .map((row) => {
    const parts = row.split(' ')
    return { iso: parts[0], dial: parts[parts.length - 1], name: parts.slice(1, -1).join(' ') }
  })

type Step = 'phone' | 'code' | 'password' | 'qr'

interface AuthResponse {
  ok: boolean
  status?: 'code_sent' | 'password_required' | 'authorized' | 'pending'
  error?: string
  flow?: string
  url?: string
  delivery?: string
  apiKey?: string
  userId?: string
  name?: string
  isAdmin?: boolean
}

export function TelegramLogin({ onDone }: { onDone?: () => void }) {
  const setSession = useOnyxBase((s) => s.setSession)
  const [step, setStep] = useState<Step>('phone')
  const [iso, setIso] = useState('IN')
  const [number, setNumber] = useState('')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [delivery, setDelivery] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [qr, setQr] = useState('')
  const [qrRun, setQrRun] = useState(0)
  const flow = useRef('')

  const country = COUNTRIES.find((c) => c.iso === iso)!
  const digits = number.replace(/\D/g, '')
  const e164 = number.trim().startsWith('+') ? `+${digits}` : `+${country.dial}${digits.replace(/^0+/, '')}`

  async function call(action: string, body: object): Promise<AuthResponse | null> {
    const res = await fetch(`/api/auth/telegram/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await res.json().catch(() => ({ ok: false, error: 'Server error. Try again.' }))) as AuthResponse
    if (!data.ok) {
      setError(data.error || 'Request failed.')
      return null
    }
    if (data.flow) flow.current = data.flow
    if (data.status === 'authorized' && data.apiKey) {
      setSession(data.apiKey, {
        userId: data.userId!,
        name: data.name ?? null,
        plan: 'unlimited',
        apiKeyName: 'Dashboard session',
        createdAt: new Date().toISOString(),
        counts: { records: 0, collections: 0, apiKeys: 0, logs: 0 },
        isAdmin: data.isAdmin,
      })
      onDone?.()
    }
    return data
  }

  async function run(fn: () => Promise<void>, e?: FormEvent) {
    e?.preventDefault()
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch {
      setError('Network error. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  const sendCode = (e: FormEvent) =>
    run(async () => {
      const r = await call('send-code', { phone: e164 })
      if (r) {
        setDelivery(r.delivery || '')
        setCode('')
        setStep('code')
      }
    }, e)

  const verify = (e: FormEvent) =>
    run(async () => {
      const r = await call('verify', { flow: flow.current, code })
      if (r?.status === 'password_required') setStep('password')
    }, e)

  const resend = () =>
    run(async () => {
      const r = await call('resend', { flow: flow.current })
      if (r) setDelivery(r.delivery || '')
    })

  const submitPassword = (e: FormEvent) =>
    run(async () => {
      await call('password', { flow: flow.current, password })
    }, e)

  // QR login: poll until the user approves inside Telegram.
  useEffect(() => {
    if (step !== 'qr') return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let current = ''
    const poll = async () => {
      try {
        const r = await call('qr', { flow: current })
        if (stopped) return
        if (!r) return
        current = r.flow || current
        if (r.status === 'password_required') return setStep('password')
        if (r.status === 'pending' && r.url) {
          setQr(await QRCode.toDataURL(r.url, { margin: 1, width: 240 }))
          timer = setTimeout(poll, 4000)
        }
      } catch {
        if (!stopped) setError('Network error while waiting for approval.')
      }
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [step, qrRun])

  const reset = () => {
    setStep('phone')
    setError('')
    setPassword('')
    setQr('')
    flow.current = ''
  }
  const spinner = busy && <Loader2 className="size-4 animate-spin" />
  const link = 'text-[12px] text-zinc-500 underline underline-offset-4 hover:text-zinc-300'

  return (
    <div className="space-y-4">
      {step === 'phone' && (
        <form onSubmit={sendCode} className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="country">Country</Label>
            <select id="country" value={iso} onChange={(e) => setIso(e.target.value)} className="h-9 w-full rounded-md border border-zinc-800 bg-[#0b0b0e] px-2 text-sm text-zinc-200">
              {COUNTRIES.map((c) => (
                <option key={c.iso} value={c.iso}>
                  {c.name} (+{c.dial})
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="phone">Telegram phone number</Label>
            <div className="flex gap-2">
              <span className="flex h-9 items-center rounded-md border border-zinc-800 bg-[#0b0b0e] px-3 font-mono text-sm text-zinc-400">+{country.dial}</span>
              <Input id="phone" type="tel" inputMode="tel" autoComplete="tel-national" value={number} onChange={(e) => setNumber(e.target.value)} placeholder="98765 43210" required />
            </div>
          </div>
          <Button type="submit" className="w-full" disabled={busy || digits.length < 5}>
            {spinner} Send login code
          </Button>
          <button type="button" className={link} onClick={() => { setError(''); setStep('qr') }}>
            Or sign in by scanning a QR code (nothing to type)
          </button>
        </form>
      )}

      {step === 'code' && (
        <form onSubmit={verify} className="space-y-3">
          <p className="text-sm text-zinc-400">
            {delivery === 'telegram_app'
              ? 'Telegram sent a login code to the Telegram app on your other devices. Open the chat named “Telegram” and enter the code here.'
              : `Enter the code Telegram sent by ${delivery || 'message'}.`}
            <span className="mt-1 block font-mono text-zinc-500">{e164}</span>
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="code">Login code</Label>
            <Input id="code" inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} maxLength={8} className="text-center font-mono text-lg tracking-[0.4em]" required />
          </div>
          <Button type="submit" className="w-full" disabled={busy || code.length < 4}>
            {spinner} Verify
          </Button>
          <div className="flex justify-between">
            <button type="button" className={link} onClick={reset}>Change number</button>
            <button type="button" className={link} onClick={resend} disabled={busy}>Resend code</button>
          </div>
        </form>
      )}

      {step === 'password' && (
        <form onSubmit={submitPassword} className="space-y-3">
          <p className="text-sm text-zinc-400">Your account has two-step verification. Enter your Telegram cloud password.</p>
          <div className="space-y-1.5">
            <Label htmlFor="password">Two-step verification password</Label>
            <Input id="password" type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} required />
          </div>
          <Button type="submit" className="w-full" disabled={busy || !password}>
            {spinner} Continue
          </Button>
          <button type="button" className={link} onClick={reset}>Start again</button>
        </form>
      )}

      {step === 'qr' && (
        <div className="space-y-3 text-center">
          <p className="text-sm text-zinc-400">On your phone open Telegram → Settings → Devices → Link Desktop Device, then scan.</p>
          <div className="mx-auto flex size-[240px] items-center justify-center rounded-lg bg-white">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {qr ? <img src={qr} alt="Telegram login QR code" width={240} height={240} /> : <Loader2 className="size-5 animate-spin text-zinc-500" />}
          </div>
          <div className="flex justify-between">
            <button type="button" className={link} onClick={reset}>Use phone number</button>
            <button type="button" className={link} onClick={() => { setError(''); setQrRun((n) => n + 1) }}>New code</button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}
    </div>
  )
}
