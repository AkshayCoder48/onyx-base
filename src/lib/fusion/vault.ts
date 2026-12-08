/**
 * V8 Fusion — Vault: encrypted configuration secrets.
 *
 * Values are sealed with AES-256-GCM using a key derived from the deployment
 * secret (CLOUDKV_SECRET — already mandatory for download tokens) + a
 * per-record random salt. The stored record NEVER contains the plaintext;
 * listing APIs return masked values + metadata only; the plaintext is
 * revealed only through the read endpoint (authorized owner or an
 * authorized share-token path). Modification history rides the existing
 * __history__ version ring automatically (the record value changes).
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { AuthenticatedUser } from '@/lib/auth'
import { FUSION_COLLECTIONS, listRecords, getRecord, putRecord, removeRecord, isPast, VAULT_MAX_BYTES } from './records'

export interface VaultSecret {
  id: string
  name: string
  group: string
  /** Encrypted payload (iv:tag:ciphertext, base64). NEVER the plaintext. */
  sealed: string
  salt: string
  /** Length of the plaintext value (for masked display like •••• (24)). */
  valueLength: number
  createdAt: string
  updatedAt: string
  updatedBy: string
}

const VAULT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const GROUP_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,47}$/

function vaultKey(salt: string): Buffer {
  const secret = process.env.CLOUDKV_SECRET || process.env.DOWNLOAD_TOKEN_SECRET || 'onyxbase-vault-dev'
  return createHash('sha256').update(`${secret}:${salt}`).digest()
}

function sealValue(plain: string): { sealed: string; salt: string } {
  const salt = randomBytes(16).toString('hex')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', vaultKey(salt), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf-8'), cipher.final()])
  return { sealed: `${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`, salt }
}

function unsealValue(sealed: string, salt: string): string | null {
  try {
    const [ivB, tagB, dataB] = sealed.split(':')
    const decipher = createDecipheriv('aes-256-gcm', vaultKey(salt), Buffer.from(ivB!, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB!, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(dataB!, 'base64')), decipher.final()]).toString('utf-8')
  } catch {
    return null // wrong key / tampered / corrupt
  }
}

export function maskSecret(s: VaultSecret): VaultSecretView {
  return {
    id: s.id,
    name: s.name,
    group: s.group,
    masked: `•••• (${s.valueLength})`,
    valueLength: s.valueLength,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    updatedBy: s.updatedBy,
  }
}

export interface VaultSecretView {
  id: string
  name: string
  group: string
  masked: string
  valueLength: number
  createdAt: string
  updatedAt: string
  updatedBy: string
}

export async function listVault(user: AuthenticatedUser, group?: string): Promise<VaultSecretView[]> {
  const rows = await listRecords<VaultSecret>(user, FUSION_COLLECTIONS.vault)
  return rows
    .map((r) => r.value)
    .filter((s) => (!group || s.group === group))
    .map(maskSecret)
    .sort((a, b) => (a.name < b.name ? -1 : 1))
}

export async function createVaultSecret(
  user: AuthenticatedUser,
  opts: { name: string; value: string; group?: string },
): Promise<{ ok: true; secret: VaultSecretView } | { ok: false; error: string }> {
  const name = opts.name?.trim() ?? ''
  if (!VAULT_RE.test(name)) return { ok: false, error: 'Secret names are letters, digits, dots, underscores and hyphens (≤64 chars).' }
  const existing = await getRecord<VaultSecret>(user, FUSION_COLLECTIONS.vault, name)
  if (existing) return { ok: false, error: `A secret named "${name}" already exists.` }
  const group = (opts.group ?? 'default').trim()
  if (group && !GROUP_RE.test(group)) return { ok: false, error: 'Invalid group name.' }
  if (Buffer.byteLength(opts.value, 'utf-8') > VAULT_MAX_BYTES) {
    return { ok: false, error: `Secret values are limited to ${VAULT_MAX_BYTES} bytes.` }
  }
  const { sealed, salt } = sealValue(opts.value)
  const now = new Date().toISOString()
  const secret: VaultSecret = {
    id: `sec_${name}`,
    name,
    group,
    sealed,
    salt,
    valueLength: opts.value.length,
    createdAt: now,
    updatedAt: now,
    updatedBy: user.apiKeyName || 'account',
  }
  putRecord(user, FUSION_COLLECTIONS.vault, name, secret)
  return { ok: true, secret: maskSecret(secret) }
}

export async function readVaultSecret(user: AuthenticatedUser, name: string): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
  const s = await getRecord<VaultSecret>(user, FUSION_COLLECTIONS.vault, name)
  if (!s) return { ok: false, error: `No secret named "${name}".` }
  const plain = unsealValue(s.sealed, s.salt)
  if (plain === null) {
    return { ok: false, error: 'The secret could not be decrypted (the deployment secret changed or the record is corrupt).' }
  }
  return { ok: true, value: plain }
}

export async function updateVaultSecret(
  user: AuthenticatedUser,
  name: string,
  opts: { value?: string; newName?: string; newGroup?: string },
): Promise<{ ok: true; secret: VaultSecretView } | { ok: false; error: string }> {
  const s = await getRecord<VaultSecret>(user, FUSION_COLLECTIONS.vault, name)
  if (!s) return { ok: false, error: `No secret named "${name}".` }
  let value = s.valueLength
  let sealed = s.sealed
  let salt = s.salt
  if (opts.value !== undefined) {
    if (Buffer.byteLength(opts.value, 'utf-8') > VAULT_MAX_BYTES) {
      return { ok: false, error: `Secret values are limited to ${VAULT_MAX_BYTES} bytes.` }
    }
    const r = sealValue(opts.value)
    sealed = r.sealed
    salt = r.salt
    value = opts.value.length
  }
  const newName = opts.newName?.trim()
  if (newName && newName !== name) {
    if (!VAULT_RE.test(newName)) return { ok: false, error: 'Invalid new name.' }
    const clash = await getRecord<VaultSecret>(user, FUSION_COLLECTIONS.vault, newName)
    if (clash) return { ok: false, error: `A secret named "${newName}" already exists.` }
  }
  const updated: VaultSecret = {
    ...s,
    name: newName ?? s.name,
    group: opts.newGroup?.trim() || s.group,
    sealed,
    salt,
    valueLength: value,
    updatedAt: new Date().toISOString(),
    updatedBy: user.apiKeyName || 'account',
  }
  if (newName && newName !== name) {
    removeRecord(user, FUSION_COLLECTIONS.vault, name)
    updated.id = `sec_${newName}`
  }
  putRecord(user, FUSION_COLLECTIONS.vault, updated.name, updated)
  return { ok: true, secret: maskSecret(updated) }
}

export async function deleteVaultSecret(user: AuthenticatedUser, name: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const removed = removeRecord(user, FUSION_COLLECTIONS.vault, name)
  return removed ? { ok: true } : { ok: false, error: `No secret named "${name}".` }
}

/** Housekeeping: purges nothing automatically (Vault records have no TTL) —
 * kept for API parity so callers know the retention model is explicit. */
export async function vaultStats(user: AuthenticatedUser): Promise<{ count: number; groups: number }> {
  const rows = await listRecords<VaultSecret>(user, FUSION_COLLECTIONS.vault)
  const groups = new Set(rows.map((r) => r.value.group))
  return { count: rows.length, groups: groups.size }
}

export { isPast }
