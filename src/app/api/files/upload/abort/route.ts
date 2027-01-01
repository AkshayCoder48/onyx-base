import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { handleUploadAbort } from '@/lib/chunked-upload-handlers'

export const runtime = 'nodejs'
export const maxDuration = 60

async function POST_handler(req: NextRequest) {
  return handleUploadAbort(req)
}

async function DELETE_handler(req: NextRequest) {
  return handleUploadAbort(req)
}

export const POST = withAccount(POST_handler)
export const DELETE = withAccount(DELETE_handler)
