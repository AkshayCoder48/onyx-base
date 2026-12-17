import { NextRequest } from 'next/server'
import { handleUploadAbort } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 60

export async function POST(req: NextRequest) {
  return handleUploadAbort(req)
}

export async function DELETE(req: NextRequest) {
  return handleUploadAbort(req)
}
