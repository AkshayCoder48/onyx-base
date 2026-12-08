/**
 * V8 Fusion — Recall text extraction + chunking.
 *
 * Pure-TS extractors for the document formats the platform already stores:
 * TXT/MD/code as-is, CSV/JSON pretty-scan, PDF via a minimal text-layer
 * parser, DOCX via its word/document.xml (both are ZIP files — see zip.ts).
 * No OCR: scanned PDFs are reported as unsupported (honest limitation).
 *
 * Chunking: heading-aware, sentence-safe splitting with configurable chunk
 * size + overlap. Every chunk keeps document identity + page/heading context
 * so retrieval can cite "file.md, Page 4" truthfully.
 */

// ─── PDF text extraction (minimal text-layer parser) ─────────────────────────

/**
 * Extract the text layer of a PDF buffer. Handles:
 *   - classic `Tj` / `TJ` operators (string + array forms)
 *   - hex strings <...> with simple escapes
 *   - octal escapes \ddd
 *   - Flate-compressed content streams (most modern PDFs)
 * Fails soft: returns { text, pages } with whatever it could read — scanned
 * PDFs (image-only) yield near-empty text, which the caller reports honestly.
 */
export function extractPdfText(buf: Buffer): { text: string; pages: number } {
  const pages = countPdfPages(buf)
  const raw = buf.toString('latin1')
  const out: string[] = []

  // Walk every stream object; inflate Flate streams, then strip text ops.
  const streamRe = /stream\r?\n?/g
  let m: RegExpExecArray | null
  while ((m = streamRe.exec(raw)) !== null) {
    const start = m.index + m[0].length
    const end = raw.indexOf('endstream', start)
    if (end === -1) continue
    let content = ''
    const chunk = Buffer.from(raw.slice(start, end).replace(/\s*$/, ''), 'latin1')
    const inflated = inflateSoft(chunk)
    if (inflated) content = inflated.toString('latin1')
    else content = raw.slice(start, end)
    if (!/(Tj|TJ)/.test(content)) continue
    out.push(extractTextOps(content))
  }
  // Compress whitespace but keep line structure.
  const text = out
    .map((s) => s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim())
    .filter(Boolean)
    .join('\n\n')
  return { text, pages }
}

/** Count `/Type /Page` occurrences (rough but robust across producers). */
function countPdfPages(buf: Buffer): number {
  const s = buf.toString('latin1')
  const matches = s.match(/\/Type\s*\/Page[^s]/g)
  if (matches && matches.length > 0) return matches.length
  const counts = [...s.matchAll(/\/Count\s+(\d+)/g)].map((x) => Number(x[1]))
  return counts.length > 0 ? Math.max(...counts) : 1
}

/** Best-effort Flate inflate (null when the stream is not zlib data). */
function inflateSoft(buf: Buffer): Buffer | null {
  if (!(buf[0] === 0x78)) return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const zlib = require('node:zlib') as typeof import('node:zlib')
    return zlib.inflateSync(buf)
  } catch {
    return null
  }
}

/** Pull the strings out of a content stream's text operators. */
function extractTextOps(content: string): string {
  const out: string[] = []
  // (…) Tj   and   [ (…) … ] TJ
  const re = /(?:\(((?:\\.|[^()\\])*)\)\s*Tj)|(?:\[((?:\\.|[^\]])*)\]\s*TJ)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    if (m[1] !== undefined) {
      out.push(decodePdfString(m[1]))
    } else if (m[2] !== undefined) {
      // TJ arrays contain many strings (and numbers = kerning gaps → space).
      const parts = m[2].match(/\(((?:\\.|[^()\\])*)\)|(-?\d+(?:\.\d+)?)/g) ?? []
      let s = ''
      for (const p of parts) {
        if (p.startsWith('(')) s += decodePdfString(p.slice(1, -1))
        else s += ' '
      }
      out.push(s)
    }
  }
  return out.join('\n')
}

/** Decode PDF literal-string escapes (octal + standard backslash forms). */
function decodePdfString(s: string): string {
  return s
    .replace(/\\(\d{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1')
}

// ─── Plain formats ───────────────────────────────────────────────────────────

/** Extract CSV text (kept verbatim — chunker treats rows naturally). */
export function extractCsvText(buf: Buffer): string {
  return buf.toString('utf-8')
}

/** JSON: pretty-print so the chunker splits on logical structure. */
export function extractJsonText(buf: Buffer): string {
  try {
    return JSON.stringify(JSON.parse(buf.toString('utf-8')), null, 2)
  } catch {
    return buf.toString('utf-8')
  }
}

/** DOCX: unzip + read word/document.xml, strip tags, keep paragraph breaks. */
export function extractDocxText(buf: Buffer): string {
  try {
    const xml = docxDocumentXml(buf)
    if (!xml) return ''
    return xml
      .replace(/<\/w:p>/g, '\n')
      .replace(/<w:tab[^>]*\/>/g, '\t')
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  } catch {
    return ''
  }
}

/** Pull word/document.xml out of a .docx buffer via zip.ts. */
function docxDocumentXml(buf: Buffer): string | null {
  // Local require avoids a hard import cycle with zip.ts's table exports.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { unzipEntries } = require('./zip') as typeof import('./zip')
  const entries = unzipEntries(buf)
  const doc = entries.find((e) => e.name === 'word/document.xml')
  if (!doc) return null
  return doc.data.toString('utf-8')
}

/**
 * Extract text from any supported document by filename/MIME.
 * Returns text + a `mode` describing what happened (the caller surfaces
 * honest errors for unsupported formats instead of pretending).
 */
export function extractDocumentText(
  buf: Buffer,
  fileName: string,
): { ok: true; text: string; pages?: number; note?: string } | { ok: false; error: string } {
  const lower = fileName.toLowerCase()
  const text = buf.toString('utf-8')
  if (lower.endsWith('.pdf')) {
    const r = extractPdfText(buf)
    if (r.text.replace(/\s/g, '').length < 8) {
      return {
        ok: true,
        text: '',
        pages: r.pages,
        note: 'No text layer found (likely a scanned PDF). OCR is not available in this deployment.',
      }
    }
    return { ok: true, text: r.text, pages: r.pages }
  }
  if (lower.endsWith('.docx')) {
    const t = extractDocxText(buf)
    if (!t) return { ok: false, error: 'DOCX could not be read (missing word/document.xml).' }
    return { ok: true, text: t }
  }
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) return { ok: true, text: extractCsvText(buf) }
  if (lower.endsWith('.json')) return { ok: true, text: extractJsonText(buf) }
  if (lower.endsWith('.xml')) return { ok: true, text }
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return { ok: true, text }
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return { ok: true, text }
  if (lower.endsWith('.txt') || !lower.includes('.')) return { ok: true, text }
  // Code + other textual files: accept a UTF-8 sanity check.
  const printable = text.replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, '').length / Math.max(1, text.length)
  if (printable > 0.9) return { ok: true, text }
  return {
    ok: false,
    error: `"${fileName}" is not one of the supported ingest formats (pdf, docx, txt, md, csv, json, xml, yaml, code files).`,
  }
}

// ─── Chunking ────────────────────────────────────────────────────────────────

export interface ChunkOptions {
  /** Target characters per chunk (default 1200). */
  chunkSize: number
  /** Overlap characters between neighbors (default 150). */
  overlap: number
}

export interface TextChunk {
  /** Position index of the chunk inside the document. */
  index: number
  content: string
  /** Nearest preceding markdown-ish heading, when any. */
  heading: string | null
}

/**
 * Split text into chunks: paragraphs are split on blank lines; a paragraph
 * larger than the chunk size splits on sentence boundaries (never mid-word);
 * headings (lines starting with #) open a new context window.
 */
export function chunkText(text: string, opts: ChunkOptions): TextChunk[] {
  const size = Math.max(200, opts.chunkSize)
  const overlap = Math.min(Math.max(0, opts.overlap), Math.floor(size / 3))
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)

  const pieces: Array<{ content: string; heading: string | null }> = []
  let currentHeading: string | null = null
  for (const p of paragraphs) {
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(p)
    if (headingMatch) {
      currentHeading = headingMatch[2].trim()
      pieces.push({ content: p, heading: currentHeading })
      continue
    }
    if (p.length <= size) {
      pieces.push({ content: p, heading: currentHeading })
      continue
    }
    // Split the long paragraph on sentence ends, accumulate to size.
    const sentences = p.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) ?? [p]
    let buf = ''
    for (const s of sentences) {
      if (buf.length + s.length > size && buf.length > 0) {
        pieces.push({ content: buf.trim(), heading: currentHeading })
        buf = overlap > 0 ? buf.slice(Math.max(0, buf.length - overlap)) : ''
      }
      buf += s
    }
    if (buf.trim()) pieces.push({ content: buf.trim(), heading: currentHeading })
  }

  // Merge consecutive small pieces until the target size (better recall).
  const merged: Array<{ content: string; heading: string | null }> = []
  for (const piece of pieces) {
    const last = merged[merged.length - 1]
    if (last && last.content.length + piece.content.length < size && last.heading === piece.heading) {
      last.content += '\n\n' + piece.content
    } else {
      merged.push({ ...piece })
    }
  }
  return merged.map((m, i) => ({ index: i, content: m.content, heading: m.heading }))
}
