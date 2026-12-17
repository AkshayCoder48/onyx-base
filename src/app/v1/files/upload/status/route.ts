import { NextRequest } from 'next/server'
import { handleUploadStatus } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 60

export async function POST(req: NextRequest) {
  return handleUploadStatus(req)
}
