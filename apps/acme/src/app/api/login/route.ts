import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserByEmail, verifyPassword } from "@/lib/state";
import { startSession } from "../session";

const input = z.object({
  email: z.string().trim().min(1),
  password: z.string().min(1),
});

export async function POST(request: NextRequest) {
  const body = input.safeParse(await request.json().catch(() => null));
  if (!body.success)
    return NextResponse.json(
      { error: "Email and password are required" },
      { status: 400 },
    );
  const { email, password } = body.data;
  const user = getUserByEmail(email);
  if (!user || !verifyPassword(user, password))
    return NextResponse.json(
      { error: "Invalid email or password" },
      { status: 401 },
    );
  return startSession(request, user, 200);
}
