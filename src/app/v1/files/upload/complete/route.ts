import { NextRequest } from 'next/server'
import { handleUploadComplete } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 300

export async function POST(req: NextRequest) {
  return handleUploadComplete(req)
}
