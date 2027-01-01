import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { fileRevoke } from '@/lib/file-links'

export const runtime = 'nodejs'

export const POST = withAccount(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => fileRevoke(req, (await params).id))

