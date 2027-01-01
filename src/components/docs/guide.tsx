'use client'

import { useSyncExternalStore } from 'react'

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold text-zinc-100">{title}</h2>
      <div className="space-y-2 text-sm leading-relaxed text-zinc-400">{children}</div>
    </section>
  )
}
const Code = ({ children }: { children: string }) => (
  <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-[#0c0c0f] p-3 font-mono text-[12px] text-zinc-300">{children}</pre>
)

export function Guide() {
  const base = useSyncExternalStore(() => () => {}, () => window.location.origin, () => '')
  const auth = `-H "Authorization: Bearer $ONYX_KEY"`
  return (
    <div className="max-w-3xl space-y-8">
      <h1 className="text-2xl font-semibold text-zinc-100">OnyxBase V10 documentation</h1>
      <Section title="How it works">
        <p>Your database is the Saved Messages chat of your own Telegram account, accessed over MTProto. A write returns success only after Telegram confirms it. Do not edit or delete messages tagged #onyxkv, #onyxidx or #onyxfile.</p>
        <p>Multi-record writes are not atomic, concurrent writers are last-write-wins, and Telegram rate limits apply (HTTP 429 with Retry-After).</p>
      </Section>
      <Section title="Authentication">
        <p>Sign in with your Telegram phone number (or QR code), then create a key under API Keys and send it as a Bearer token. A key carries your encrypted Telegram session: treat it like your account password. Revoking the Telegram session disables every key and public link created from it.</p>
      </Section>
      <Section title="KV commands">
        <p>GET, SET, UPDATE, UPSERT, DELETE, EXISTS, KEYS, SCAN, MGET, MSET, MDELETE, INCREMENT, DECREMENT, EXPIRE, TTL, FLUSH, NAMESPACES. A namespace is a collection, shared with the dashboard and the /v1 API.</p>
        <Code>{`curl ${base}/api/v10/kv ${auth} \\
  -H "Content-Type: application/json" \\
  -d '{"cmd":"SET","namespace":"users","key":"1001","value":{"name":"Example"},"ttl":3600}'`}</Code>
      </Section>
      <Section title="REST (/v1)">
        <Code>{`curl ${base}/v1/set ${auth} -H "Content-Type: application/json" -d '{"key":"greeting","value":"hello"}'
curl ${base}/v1/get/greeting ${auth}
curl ${base}/v1/list ${auth}
curl -X DELETE ${base}/v1/delete/greeting ${auth}`}</Code>
      </Section>
      <Section title="Files">
        <Code>{`curl ${base}/api/files ${auth} -F "file=@photo.jpg"
curl ${base}/api/files ${auth}`}</Code>
        <p>Public files are served at /f/&lt;fileId&gt; with Range support. Revoking a link rotates the file&apos;s public ID. On hosts with a small request-body limit (Vercel: 4.5 MB), use /api/files/upload/init, chunk and complete.</p>
      </Section>
      <Section title="Reference">
        <p>
          <a className="text-emerald-400 underline" href="/api/openapi.json">OpenAPI specification</a> · <a className="text-emerald-400 underline" href="/llms.txt">llms.txt</a>
        </p>
      </Section>
    </div>
  )
}
