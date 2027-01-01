'use client'

/** Administrator console: health, statistics, users, errors, maintenance. */
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'

interface System {
  connections: number
  cachedDatabases: number
  rpc: { rpc: number; errors: number; floodWaits: number; avgMs: number; byLabel: Record<string, { n: number; ms: number }>; recentErrors: { at: string; label: string; error: string }[] }
  engine: Record<string, number>
  ownDatabase: { entries: number; indexRevision: number; byKind: Record<string, number> }
  registry: { persistent: boolean; token: string | null }
}
interface User { uid: string; name: string; username: string | null; phoneMasked: string; suspended: boolean; lastSeen: string }

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-zinc-800 bg-[#101013] p-4">
      <h2 className="mb-2 text-sm font-semibold text-zinc-100">{title}</h2>
      <div className="overflow-x-auto text-xs text-zinc-400">{children}</div>
    </section>
  )
}
const Rows = ({ data }: { data: Record<string, React.ReactNode> }) => (
  <dl>
    {Object.entries(data).map(([k, v]) => (
      <div key={k} className="flex justify-between border-t border-zinc-800 py-1">
        <dt>{k}</dt>
        <dd className="font-mono text-zinc-200">{v}</dd>
      </div>
    ))}
  </dl>
)

export function AdminDashboard() {
  const setAdminMode = useOnyxBase((s) => s.setAdminMode)
  const sys = useQuery({ queryKey: ['admin-system'], queryFn: () => api<System>('/api/v10/admin') })
  const users = useQuery({ queryKey: ['admin-users'], queryFn: () => api<{ users: User[]; persistent: boolean }>('/api/admin/users') })

  const maintain = async (action: string) => {
    await api('/api/v10/admin', { method: 'POST', body: JSON.stringify({ action }) })
    await sys.refetch()
  }
  const suspend = async (u: User) => {
    await api(`/api/admin/users/${u.uid}`, { method: 'PATCH', body: JSON.stringify({ suspended: !u.suspended }) })
    await users.refetch()
  }
  const s = sys.data

  return (
    <div className="min-h-screen space-y-3 bg-background p-3 sm:space-y-4 sm:p-4 lg:p-8">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-sm font-semibold text-zinc-100 sm:text-lg"><span className="hidden sm:inline">OnyxBase V10 · </span>Administrator</h1>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => { void sys.refetch(); void users.refetch() }}>Refresh</Button>
          <Button size="sm" onClick={() => setAdminMode(false)}>Open my database</Button>
        </div>
      </header>
      {(sys.error || users.error) && <p className="text-sm text-red-400">{(sys.error || users.error)?.message}</p>}
      {s && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <Card title="Service health (this instance)">
            <Rows data={{ 'MTProto connections': s.connections, 'Cached databases': s.cachedDatabases, 'RPC calls': s.rpc.rpc, 'Average RPC ms': s.rpc.avgMs, 'RPC errors': s.rpc.errors, 'Flood waits': s.rpc.floodWaits }} />
          </Card>
          <Card title="KV engine">
            <Rows data={s.engine} />
            <div className="mt-3 flex gap-2">
              <Button size="sm" variant="outline" onClick={() => maintain('reload-cache')}>Reload cache</Button>
              <Button size="sm" variant="outline" onClick={() => window.confirm('Rebuild the index from record messages?') && maintain('rebuild-index')}>Rebuild index</Button>
            </div>
          </Card>
          <Card title="My database">
            <Rows data={{ Entries: s.ownDatabase.entries, 'Index revision': s.ownDatabase.indexRevision, ...s.ownDatabase.byKind }} />
          </Card>
        </div>
      )}
      <Card title="Users">
        {!users.data?.persistent && s?.registry.token && (
          <div className="mb-3 space-y-1 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-amber-200">
            <p>This list is in memory only. To keep it in your Saved Messages, set this as the ONYXBASE_REGISTRY_TOKEN environment variable and redeploy:</p>
            <code className="block break-all">{s.registry.token}</code>
          </div>
        )}
        <table className="w-full">
          <tbody>
            {users.data?.users.map((u) => (
              <tr key={u.uid} className="border-t border-zinc-800">
                <td className="py-1.5 text-zinc-200">{u.name} {u.username && <span className="text-zinc-500">@{u.username}</span>}</td>
                <td className="font-mono">{u.phoneMasked}</td>
                <td>{new Date(u.lastSeen).toLocaleString()}</td>
                <td className="text-right"><Button size="sm" variant="outline" onClick={() => suspend(u)}>{u.suspended ? 'Restore' : 'Suspend'}</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-zinc-600">Only identity metadata is visible here. Other users’ Saved Messages are never accessible to the administrator.</p>
      </Card>
      {s && (
        <Card title="Recent errors">
          {s.rpc.recentErrors.length === 0 ? 'None.' : s.rpc.recentErrors.map((e, i) => (
            <div key={i} className="border-t border-zinc-800 py-1 font-mono">{e.at} · {e.label} · {e.error}</div>
          ))}
        </Card>
      )}
    </div>
  )
}
