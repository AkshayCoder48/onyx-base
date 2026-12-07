'use client'

import { useEffect, useState } from 'react'

/** The flat /api/* surface rendered from the live OpenAPI registry (the
 *  same single source that generates /llms.txt + /llms-full.txt). */
export function UnifiedApiTable() {
  const [rows, setRows] = useState<Array<{ method: string; path: string; summary: string }>>([])
  useEffect(() => {
    fetch('/openapi.json')
      .then((r) => r.json())
      .then((spec) => {
        const out: Array<{ method: string; path: string; summary: string }> = []
        for (const [path, ops] of Object.entries((spec?.paths ?? {}) as Record<string, Record<string, { summary?: string }>>)) {
          for (const [method, op] of Object.entries(ops)) {
            out.push({ method: method.toUpperCase(), path, summary: op.summary ?? '' })
          }
        }
        out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
        setRows(out)
      })
      .catch(() => setRows([]))
  }, [])
  const color = (m: string) => (m === 'GET' ? '#0e9f6e' : m === 'POST' ? '#5850ec' : m === 'PUT' || m === 'PATCH' ? '#c27803' : '#e02424')
  return (
    <div className="glass rounded-3xl p-4 overflow-x-auto scroll-slim">
      <table className="w-full text-[12.5px] border-collapse">
        <thead>
          <tr className="text-left text-[10px] font-mono uppercase tracking-wider text-muted-foreground/70 border-b border-black/5">
            <th className="py-2 pr-4">Method</th>
            <th className="py-2 pr-4">Path</th>
            <th className="py-2">Description</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.method + r.path} className="border-b border-black/[0.04] last:border-0">
              <td className="py-1.5 pr-4 font-mono text-[11px] font-bold" style={{ color: color(r.method) }}>{r.method}</td>
              <td className="py-1.5 pr-4 font-mono text-[11.5px]">{r.path}</td>
              <td className="py-1.5 text-muted-foreground">{r.summary}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr><td colSpan={3} className="py-4 text-center text-muted-foreground text-[12px]">Loading the endpoint registry…</td></tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
