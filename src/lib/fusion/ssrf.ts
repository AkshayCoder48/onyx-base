/**
 * V8 Fusion — SSRF guard for URL imports (Fetch, Recall website ingestion).
 *
 * Blocks localhost / private-network destinations, enforces http(s) only,
 * validates redirects against the same rules, and applies timeouts +
 * size caps. Used by every feature that pulls bytes from a remote URL.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/** Protocols the importer will follow. */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/** Private / reserved IPv4 + IPv6 ranges that must never be fetched. */
function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    if (a === 10 || a === 127) return true // private + loopback
    if (a === 192 && b === 168) return true // private
    if (a === 172 && b >= 16 && b <= 31) return true // private
    if (a === 169 && b === 254) return true // link-local (cloud metadata!)
    if (a === 0) return true // "this network"
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    return false
  }
  const v6 = ip.toLowerCase()
  if (v6 === '::' || v6 === '::1') return true // unspecified + loopback
  if (v6.startsWith('fc') || v6.startsWith('fd')) return true // unique local
  if (v6.startsWith('fe80')) return true // link-local
  if (v6.startsWith('::ffff:')) return isPrivateIp(v6.slice(7)) // v4-mapped
  return false
}

export interface UrlCheck {
  ok: boolean
  error?: string
  host: string
  hostname: string
}

/** Validate a URL string BEFORE any network activity. */
export function checkUrl(raw: string): UrlCheck {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return { ok: false, error: 'Invalid URL.', host: '', hostname: '' }
  }
  if (!ALLOWED_PROTOCOLS.has(u.protocol)) {
    return { ok: false, error: `Unsupported protocol "${u.protocol}" — only http(s) URLs can be imported.`, host: u.host, hostname: u.hostname }
  }
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  // Literal IP: check directly.
  if (isIP(hostname)) {
    if (isPrivateIp(hostname)) return { ok: false, error: 'That address is a private/loopback IP and cannot be fetched.', host: u.host, hostname }
    return { ok: true, host: u.host, hostname }
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.internal') || hostname.endsWith('.local')) {
    return { ok: false, error: 'Localhost-style hostnames are not fetchable.', host: u.host, hostname }
  }
  return { ok: true, host: u.host, hostname }
}

/** Resolve a hostname and reject when ANY resolved address is private
 * (DNS rebinding guard — the check must happen against the real IPs). */
export async function checkResolvedHostname(hostname: string): Promise<{ ok: boolean; error?: string }> {
  if (isIP(hostname)) return { ok: true }
  try {
    const addrs = await lookup(hostname, { all: true })
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        return { ok: false, error: `"${hostname}" resolves to a private address (${a.address}) — refused.` }
      }
    }
    return { ok: true }
  } catch {
    return { ok: false, error: `Could not resolve "${hostname}".` }
  }
}

/** Re-validate a redirect target (same rules; call on every hop). */
export function checkRedirect(from: string, to: string): { ok: boolean; error?: string } {
  const check = checkUrl(to)
  if (!check.ok) return { ok: false, error: `Redirect refused: ${check.error}` }
  // Protocol downgrade https → http is refused.
  try {
    const f = new URL(from)
    const t = new URL(to)
    if (f.protocol === 'https:' && t.protocol === 'http:') {
      return { ok: false, error: 'Redirect downgrades https to http — refused.' }
    }
  } catch {
    return { ok: false, error: 'Malformed redirect target.' }
  }
  return { ok: true }
}

/**
 * Fetch remote bytes with the full guard: URL validation, DNS resolution
 * check, bounded redirects (each re-validated), timeout and a size cap
 * enforced while streaming the body.
 */
export async function guardedFetch(
  url: string,
  opts: { timeoutMs: number; maxBytes: number },
): Promise<{ ok: true; bytes: Buffer; contentType: string | null; finalUrl: string } | { ok: false; error: string; status?: number }> {
  const check = checkUrl(url)
  if (!check.ok) return { ok: false, error: check.error! }
  const dns = await checkResolvedHostname(check.hostname)
  if (!dns.ok) return { ok: false, error: dns.error! }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  try {
    let current = url
    let hops = 0
    // Manual redirect walk so every hop is re-validated (fetch would follow
    // blindly into private ranges).
    for (;;) {
      const res = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': 'OnyxBase-Fetch/1.0 (+import)' },
      })
      const location = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && location) {
        if (++hops > 5) return { ok: false, error: 'Too many redirects.', status: res.status }
        const next = new URL(location, current).toString()
        const rc = checkRedirect(current, next)
        if (!rc.ok) return { ok: false, error: rc.error!, status: res.status }
        const dnsNext = await checkResolvedHostname(new URL(next).hostname.toLowerCase().replace(/^\[|\]$/g, ''))
        if (!dnsNext.ok) return { ok: false, error: dnsNext.error!, status: res.status }
        current = next
        continue
      }
      if (!res.ok && !(res.status === 304)) {
        return { ok: false, error: `Remote server returned ${res.status}.`, status: res.status }
      }
      // Stream with a size cap (never buffer more than maxBytes).
      const contentLength = Number(res.headers.get('content-length') ?? 0)
      if (contentLength > opts.maxBytes) {
        return { ok: false, error: `Remote file is ${(contentLength / 1024 / 1024).toFixed(1)} MB — the import limit is ${(opts.maxBytes / 1024 / 1024).toFixed(1)} MB.` }
      }
      const reader = res.body?.getReader()
      if (!reader) return { ok: false, error: 'Remote server returned no body.' }
      const chunks: Buffer[] = []
      let received = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += value!.byteLength
        if (received > opts.maxBytes) {
          await reader.cancel().catch(() => undefined)
          return { ok: false, error: `Download exceeded the ${(opts.maxBytes / 1024 / 1024).toFixed(1)} MB import limit.` }
        }
        chunks.push(Buffer.from(value!))
      }
      return { ok: true, bytes: Buffer.concat(chunks), contentType: res.headers.get('content-type'), finalUrl: current }
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, error: `Download timed out after ${Math.round(opts.timeoutMs / 1000)}s.` }
    }
    return { ok: false, error: err instanceof Error ? err.message : 'Fetch failed.' }
  } finally {
    clearTimeout(timer)
  }
}
