import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { handleUploadChunk } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 120

async function POST_handler(req: NextRequest) {
  return handleUploadChunk(req)
}

async function PUT_handler(req: NextRequest) {
  return handleUploadChunk(req)
}

export const POST = withAccount(POST_handler)
export const PUT = withAccount(PUT_handler)
