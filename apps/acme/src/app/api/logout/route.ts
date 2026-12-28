import { type NextRequest, NextResponse } from "next/server";
import { deleteSession, getSession } from "@/lib/state";
import { sessionChanged } from "../session";

export async function POST(request: NextRequest) {
  const session = request.cookies.get("session");
  if (session) {
    const changed = sessionChanged(request, getSession(session.value)?.userId);
    if (changed) return changed;
    deleteSession(session.value);
  }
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
