import { type NextRequest, NextResponse } from "next/server";
import { deleteSession } from "@/lib/state";

export async function POST(request: NextRequest) {
  const session = request.cookies.get("session");
  if (session) deleteSession(session.value);
  const response = NextResponse.json({ success: true });
  response.cookies.set("session", "", {
    httpOnly: true,
    secure: request.nextUrl.protocol === "https:",
    sameSite: "lax",
    maxAge: 0,
    path: "/",
  });
  return response;
}
