import { withAccount } from '@/lib/account'
import { NextResponse } from "next/server";

async function GET_handler() {
  return NextResponse.json({ message: "Hello, world!" });
}

export const GET = withAccount(GET_handler)
