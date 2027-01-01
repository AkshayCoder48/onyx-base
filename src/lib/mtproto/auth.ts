/** Native Telegram login: phone code, 2FA and QR. Flow state is sealed, not stored. */
import { Api, type TelegramClient } from 'telegram/index.js'
import { computeCheck } from 'telegram/Password.js'
import { apiCredentials, exportSession, FloodWaitError, newClient } from './core'
import { seal, unseal } from './seal'

export class LoginError extends Error {
  constructor(message: string, public code: string, public status = 400) {
    super(message)
  }
}

export interface Authorized {
  kind: 'authorized'
  dc: number
  authKey: Buffer
  uid: string
}
export type VerifyResult = Authorized | { kind: 'password'; flow: string }

interface FlowState {
  p?: string
  h?: string
}

const flowToken = (client: TelegramClient, state: FlowState) =>
  seal({ t: 'f', ...exportSession(client), uid: '0', exp: Math.floor(Date.now() / 1000) + 900, extra: JSON.stringify(state) })

const MESSAGES: Record<string, string> = {
  PHONE_NUMBER_INVALID: 'That phone number is not valid.',
  PHONE_NUMBER_BANNED: 'Telegram has banned this number.',
  PHONE_NUMBER_FLOOD: 'Too many code requests for this number. Try again later.',
  PHONE_PASSWORD_FLOOD: 'Too many attempts. Try again later.',
  PHONE_CODE_INVALID: 'Wrong code.',
  PHONE_CODE_EMPTY: 'Enter the code.',
  PHONE_CODE_EXPIRED: 'The code expired. Request a new one.',
  PASSWORD_HASH_INVALID: 'Wrong two-step verification password.',
  SEND_CODE_UNAVAILABLE: 'Telegram offers no further delivery method for this code yet.',
  AUTH_RESTART: 'Telegram asked to restart the login. Request a new code.',
}

function translate(e: unknown): never {
  if (e instanceof LoginError || e instanceof FloodWaitError) throw e
  const err = e as { errorMessage?: string; seconds?: number }
  if (err.seconds) throw new FloodWaitError(err.seconds)
  const code = err.errorMessage
  if (code) throw new LoginError(MESSAGES[code] ?? `Telegram refused the request (${code}).`, code)
  throw e
}

async function withFlow<T>(flow: string | null, fn: (c: TelegramClient, s: FlowState) => Promise<T>): Promise<T> {
  let state: FlowState = {}
  let client: TelegramClient | undefined
  try {
    if (flow) {
      const f = unseal(flow, 'f')
      if (!f) throw new LoginError('This login attempt expired. Start again.', 'flow_expired')
      state = JSON.parse(f.extra)
      client = await newClient(f.dc, f.authKey)
    } else {
      client = await newClient()
    }
    return await fn(client, state)
  } catch (e) {
    return translate(e)
  } finally {
    await client?.destroy().catch(() => {})
  }
}

const delivery = (t: unknown) => {
  const name = (t as { className?: string })?.className ?? ''
  if (name.includes('App')) return 'telegram_app'
  if (name.includes('Sms')) return 'sms'
  if (name.includes('Call')) return 'call'
  return name.replace('auth.SentCodeType', '').toLowerCase() || 'unknown'
}

function sent(client: TelegramClient, phone: string, r: unknown) {
  const code = r as Api.auth.SentCode
  if (!code.phoneCodeHash) throw new LoginError('Telegram did not issue a login code for this number.', 'no_code')
  return { flow: flowToken(client, { p: phone, h: code.phoneCodeHash }), delivery: delivery(code.type), length: (code.type as { length?: number }).length ?? 5 }
}

export function sendCode(phone: string) {
  return withFlow(null, async (client) => {
    const { apiId, apiHash } = apiCredentials()
    // invoke() follows PHONE_MIGRATE to the account's home datacenter
    const r = await client.invoke(new Api.auth.SendCode({ phoneNumber: phone, apiId, apiHash, settings: new Api.CodeSettings({}) }))
    return sent(client, phone, r)
  })
}

export function resendCode(flow: string) {
  return withFlow(flow, async (client, s) => sent(client, s.p!, await client.invoke(new Api.auth.ResendCode({ phoneNumber: s.p!, phoneCodeHash: s.h! }))))
}

function authorized(client: TelegramClient, auth: unknown): Authorized {
  const a = auth as { className: string; user?: { id: unknown } }
  if (a.className === 'auth.AuthorizationSignUpRequired' || !a.user) {
    throw new LoginError('No Telegram account exists for this number. Create one in the Telegram app first.', 'sign_up_required')
  }
  return { kind: 'authorized', ...exportSession(client), uid: String(a.user.id) }
}

const needsPassword = (e: unknown) => (e as { errorMessage?: string }).errorMessage === 'SESSION_PASSWORD_NEEDED'

export function verifyCode(flow: string, code: string): Promise<VerifyResult> {
  return withFlow<VerifyResult>(flow, async (client, s) => {
    try {
      return authorized(client, await client.invoke(new Api.auth.SignIn({ phoneNumber: s.p!, phoneCodeHash: s.h!, phoneCode: code })))
    } catch (e) {
      if (needsPassword(e)) return { kind: 'password', flow: flowToken(client, s) }
      throw e
    }
  })
}

export function verifyPassword(flow: string, password: string): Promise<Authorized> {
  return withFlow(flow, async (client) => {
    const info = await client.invoke(new Api.account.GetPassword())
    const check = await computeCheck(info, password)
    return authorized(client, await client.invoke(new Api.auth.CheckPassword({ password: check })))
  })
}

// ── QR login: the user approves inside Telegram, nothing to type ────────────
async function qrStep(client: TelegramClient): Promise<VerifyResult | { kind: 'pending'; flow: string; url: string }> {
  const { apiId, apiHash } = apiCredentials()
  try {
    let r: Api.auth.TypeLoginToken = await client.invoke(new Api.auth.ExportLoginToken({ apiId, apiHash, exceptIds: [] }))
    if (r instanceof Api.auth.LoginTokenMigrateTo) {
      await (client as unknown as { _switchDC(dc: number): Promise<boolean> })._switchDC(r.dcId)
      r = await client.invoke(new Api.auth.ImportLoginToken({ token: r.token }))
    }
    if (r instanceof Api.auth.LoginTokenSuccess) return authorized(client, r.authorization)
    const token = (r as Api.auth.LoginToken).token
    return { kind: 'pending', flow: flowToken(client, {}), url: `tg://login?token=${Buffer.from(token).toString('base64url')}` }
  } catch (e) {
    if (needsPassword(e)) return { kind: 'password', flow: flowToken(client, {}) }
    throw e
  }
}
export const qrLogin = (flow: string | null) => withFlow(flow, (client) => qrStep(client))
