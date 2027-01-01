import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { handleUploadComplete } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 300

async function POST_handler(req: NextRequest) {
  return handleUploadComplete(req)
}

export const POST = withAccount(POST_handler)
