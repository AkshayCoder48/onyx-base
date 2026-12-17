import { NextRequest } from 'next/server'
import { handleUploadChunk } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 120

export async function POST(req: NextRequest) {
  return handleUploadChunk(req)
}

export async function PUT(req: NextRequest) {
  return handleUploadChunk(req)
}
