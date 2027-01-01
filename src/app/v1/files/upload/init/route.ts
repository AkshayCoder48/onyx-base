import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { handleUploadInit } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 60

async function POST_handler(req: NextRequest) {
  return handleUploadInit(req)
}

export const POST = withAccount(POST_handler)
