'use client'

/**
 * AddAccountDialog — sign in to ANOTHER account without disturbing the
 * current session. On success `setSession()` folds the new account into the
 * multi-account ring (previous accounts stay signed in — instant switching
 * via the chip arrow) and makes it the active one.
 *
 * Two modes, same as the login screen:
 *   - 'key'   → POST /api/auth/verify { apiKey }
 *   - 'email' → POST /api/auth/login { email, password }
 */
import { useState } from 'react'
import { KeyRound, Loader2, Mail } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useOnyxBase, type SessionUser } from '@/lib/store'
import { cn } from '@/lib/utils'

export function AddAccountDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const setSession = useOnyxBase((s) => s.setSession)
  const [mode, setMode] = useState<'key' | 'email'>('key')
  const [apiKey, setApiKey] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  async function addAccount(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    if (mode === 'key' && !apiKey.trim()) return toast.error('Paste the API key first')
    if (mode === 'email' && (!email.trim() || !password)) return toast.error('Email and password are required')
    setBusy(true)
    try {
      let user: SessionUser
      if (mode === 'key') {
        const key = apiKey.trim()
        const res = await api<{
          userId: string
          name: string | null
          plan: string
          apiKeyName: string
          createdAt: string
          counts: SessionUser['counts']
          isAdmin?: boolean
        }>('/api/auth/verify', { method: 'POST', body: JSON.stringify({ apiKey: key }) })
        user = {
          userId: res.userId,
          name: res.name,
          email: null,
          plan: res.plan,
          apiKeyName: res.apiKeyName,
          createdAt: res.createdAt,
          counts: res.counts ?? { records: 0, collections: 0, apiKeys: 0, logs: 0 },
          isAdmin: res.isAdmin,
        }
        setSession(key, user)
      } else {
        const res = await api<{
          userId: string
          apiKey: string
          apiKeyName: string
          name: string | null
          email: string | null
          plan: string
          createdAt: string
          counts: SessionUser['counts']
          isAdmin?: boolean
        }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: email.trim(), password }) })
        user = {
          userId: res.userId,
          name: res.name,
          email: res.email,
          plan: res.plan,
          apiKeyName: res.apiKeyName,
          createdAt: res.createdAt,
          counts: res.counts ?? { records: 0, collections: 0, apiKeys: 0, logs: 0 },
          isAdmin: res.isAdmin,
        }
        setSession(res.apiKey, user)
      }
      toast.success(`Added account ${user.userId}`)
      onOpenChange(false)
      setApiKey('')
      setEmail('')
      setPassword('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Sign-in failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-zinc-800 bg-[#101013] sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-zinc-100">Add account</DialogTitle>
          <DialogDescription className="text-zinc-500">
            Sign in with an API key or email + password. Accounts stay signed in — switch anytime from the account chip.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={addAccount} className="space-y-3">
          <div className="grid grid-cols-2 gap-1 rounded-md border border-zinc-800 bg-[#0b0b0e] p-1">
            {(['key', 'email'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={cn(
                  'flex items-center justify-center gap-1.5 rounded-[5px] px-2 py-1.5 text-[12px] transition-colors',
                  mode === m ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300',
                )}
              >
                {m === 'key' ? <KeyRound className="size-3.5" /> : <Mail className="size-3.5" />}
                {m === 'key' ? 'API key' : 'Email'}
              </button>
            ))}
          </div>
          {mode === 'key' ? (
            <Input
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="kv_live_… or onyxbase_…"
              autoComplete="off"
              spellCheck={false}
              className="border-zinc-800 bg-[#0b0b0e] font-mono text-[12px]"
            />
          ) : (
            <div className="space-y-2">
              <Input
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                autoComplete="username"
                className="border-zinc-800 bg-[#0b0b0e]"
              />
              <Input
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                type="password"
                placeholder="Password"
                autoComplete="current-password"
                className="border-zinc-800 bg-[#0b0b0e]"
              />
            </div>
          )}
          <DialogFooter className="pt-1">
            <Button
              type="submit"
              disabled={busy}
              className="bg-emerald-500 text-black hover:bg-emerald-400"
            >
              {busy && <Loader2 className="size-4 animate-spin" />}
              Sign in
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
