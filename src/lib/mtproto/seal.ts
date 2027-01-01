/**
 * Sealed credentials (AES-256-GCM). An OnyxBase credential IS the encrypted
 * MTProto session, so no server-side database is needed to hold sessions.
 *
 *   k = API key / dashboard session  (authenticates)
 *   c = capability embedded in public ids and share links (loads data only,
 *       NEVER authenticates)
 *   f = short-lived login flow state
 */
import crypto from 'node:crypto'

export type SealType = 'k' | 'c' | 'f'

export interface Sealed {
  t: SealType
  dc: number
  authKey: Buffer
  uid: string
  /** unix seconds, 0 = never */
  exp: number
  extra: string
}

export const KEY_PREFIX = 'kv_live_'
export const CAP_SEPARATOR = '~'

function secretKey(): Buffer {
  const s = process.env.ONYXBASE_SESSION_SECRET
  if (!s || s.length < 32) {
    throw new Error('ONYXBASE_SESSION_SECRET must be set (at least 32 characters).')
  }
  return crypto.createHash('sha256').update(s).digest()
}

export function seal(p: Sealed): string {
  const head = Buffer.alloc(1 + 1 + 8 + 4 + 2)
  head.write(p.t, 0, 'ascii')
  head.writeUInt8(p.dc, 1)
  head.writeBigUInt64BE(BigInt(p.uid || '0'), 2)
  head.writeUInt32BE(p.exp, 10)
  head.writeUInt16BE(p.authKey.length, 14)
  const plain = Buffer.concat([head, p.authKey, Buffer.from(p.extra, 'utf8')])
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv)
  const ct = Buffer.concat([c.update(plain), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')
}

export function unseal(token: string, expected?: SealType): Sealed | null {
  try {
    const raw = Buffer.from(token.replace(KEY_PREFIX, ''), 'base64url')
    if (raw.length < 12 + 16 + 16) return null
    const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), raw.subarray(0, 12))
    d.setAuthTag(raw.subarray(12, 28))
    const p = Buffer.concat([d.update(raw.subarray(28)), d.final()])
    const keyLen = p.readUInt16BE(14)
    const out: Sealed = {
      t: p.toString('ascii', 0, 1) as SealType,
      dc: p.readUInt8(1),
      uid: p.readBigUInt64BE(2).toString(),
      exp: p.readUInt32BE(10),
      authKey: Buffer.from(p.subarray(16, 16 + keyLen)),
      extra: p.toString('utf8', 16 + keyLen),
    }
    if (expected && out.t !== expected) return null
    if (out.exp && out.exp * 1000 < Date.now()) return null
    return out
  } catch {
    return null
  }
}

const TOKEN_RE = /(?:kv_live_|~)([A-Za-z0-9_-]{340,})/

/** Find a sealed credential/capability inside a header or URL string. */
export function findSealed(text: string | null | undefined): Sealed | null {
  if (!text) return null
  const m = TOKEN_RE.exec(text)
  return m ? unseal(m[1]) : null
}
