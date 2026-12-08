/**
 * OnyxBase — credential-pattern guard for client-side function code.
 *
 * PRD §4 Functions: "Sensitive secrets must never be exposed to
 * browser-executed functions." Functions are stored in OnyxBase and
 * executed in the USER'S BROWSER — so any embedded credential would be
 * readable by anyone who fetches the function. This guard refuses to
 * store function code that contains patterns matching live credentials.
 */

const SECRET_PATTERNS: RegExp[] = [
  /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/,            // telegram bot tokens
  /\bghp_[A-Za-z0-9]{20,}\b/,                    // github PATs
  /\bghs_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,                     // openai-style keys
  /\b(kv_live_|onyxbase_)[A-Za-z0-9]{8,}\b/,     // our own keys
  /\bstok_[A-Za-z0-9]{8,}\b/,                    // share tokens
  /\bAKIA[0-9A-Z]{16}\b/,                        // aws access keys
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,            // slack tokens
]

/** Returns the refusal message when the code embeds a credential-like
 * secret, or null when the code is clean. */
export default function scanCodeForSecrets(code: string): string | null {
  for (const re of SECRET_PATTERNS) {
    const m = code.match(re)
    if (m) {
      return `Refusing to store function code: it contains what looks like a live credential (${m[0].slice(0, 12)}…). Functions execute in the browser — secrets must NEVER be embedded. Store secrets in the Vault instead (browser functions can never read it).`
    }
  }
  return null
}
