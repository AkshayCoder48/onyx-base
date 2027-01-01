import { NextRequest } from 'next/server'
import { errorResponse } from '@/lib/account'
import { LoginError, qrLogin, resendCode, sendCode, verifyCode, verifyPassword, type Authorized } from '@/lib/mtproto/auth'
import { completeLogin } from '@/lib/login'

export const runtime = 'nodejs'
export const maxDuration = 60

/** In-memory abuse limiter (per instance); Telegram enforces its own limits too. */
const hits = new Map<string, number[]>()
function limited(key: string, max: number, windowMs = 10 * 60_000) {
  const now = Date.now()
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs)
  list.push(now)
  hits.set(key, list)
  if (hits.size > 5000) hits.clear()
  return list.length > max
}

const json = (body: object, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

async function signedIn(auth: Authorized) {
  const session = await completeLogin(auth)
  if (!session) return json({ ok: false, error: 'This account has been suspended.' }, 403)
  return json({ ok: true, status: 'authorized', ...session })
}

// Bodies carry phone numbers, codes and passwords: they are never logged.
export async function POST(req: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  const { action } = await params
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local'
  const body = await req.json().catch(() => ({}))
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : '')
  try {
    if (limited(`all:${ip}`, action === 'qr' ? 400 : 40)) return json({ ok: false, error: 'Too many attempts. Wait a few minutes.' }, 429)
    const flow = str(body.flow, 2000)
    switch (action) {
      case 'send-code': {
        const phone = '+' + str(body.phone, 32).replace(/\D/g, '')
        if (!/^\+[1-9]\d{7,14}$/.test(phone)) return json({ ok: false, error: 'Enter a valid international phone number.' }, 400)
        if (limited(`code:${ip}`, 5) || limited(`phone:${phone}`, 5)) return json({ ok: false, error: 'Too many code requests. Wait a few minutes.' }, 429)
        return json({ ok: true, status: 'code_sent', ...(await sendCode(phone)) })
      }
      case 'resend':
        return json({ ok: true, status: 'code_sent', ...(await resendCode(flow)) })
      case 'verify': {
        const code = str(body.code, 12).replace(/\D/g, '')
        if (!flow || !code) return json({ ok: false, error: 'Enter the code.' }, 400)
        const r = await verifyCode(flow, code)
        return r.kind === 'password' ? json({ ok: true, status: 'password_required', flow: r.flow }) : signedIn(r)
      }
      case 'password': {
        const password = str(body.password, 256)
        if (!flow || !password) return json({ ok: false, error: 'Enter your two-step verification password.' }, 400)
        return signedIn(await verifyPassword(flow, password))
      }
      case 'qr': {
        const r = await qrLogin(flow || null)
        if (r.kind === 'authorized') return signedIn(r)
        if (r.kind === 'password') return json({ ok: true, status: 'password_required', flow: r.flow })
        return json({ ok: true, status: 'pending', flow: r.flow, url: r.url })
      }
      default:
        return json({ ok: false, error: 'Unknown action.' }, 404)
    }
  } catch (e) {
    if (e instanceof LoginError) return json({ ok: false, error: e.message, code: e.code }, e.status)
    return errorResponse(e)
  }
}
