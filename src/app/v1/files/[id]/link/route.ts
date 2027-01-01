import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { fileLink } from '@/lib/file-links'

export const runtime = 'nodejs'

export const POST = withAccount(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => fileLink(req, (await params).id))
export const GET = POST
