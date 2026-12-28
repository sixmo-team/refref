import { type NextRequest, NextResponse } from "next/server";
import { isRegisteredHere } from "@/lib/refref-server";
import {
  createSession,
  deleteSession,
  getSession,
  getUserById,
  type User,
} from "@/lib/state";

/** Only call after checking the password or authenticating the session. */
export function registrationError(user: User) {
  try {
    if (!isRegisteredHere(user))
      return NextResponse.json(
        { error: "Finish signup in this demo before signing in." },
        { status: 409 },
      );
  } catch {
    return NextResponse.json(
      { error: "Demo configuration unavailable" },
      { status: 503 },
    );
  }
  return undefined;
}

export function startSession(request: NextRequest, user: User, status: 200 | 201) {
  const error = registrationError(user);
  if (error) return error;
  const previous = request.cookies.get("session");
  if (previous) deleteSession(previous.value);
  const session = createSession(user.id);
  const response = NextResponse.json(
    { success: true, user: { id: user.id, email: user.email, name: user.name } },
    { status, headers: { "Cache-Control": "no-store" } },
  );
  if (request.cookies.has("refref_handle"))
    response.cookies.set("refref_handle", "", { path: "/", maxAge: 0 });
  response.cookies.set("session", session.id, {
    httpOnly: true,
    secure: request.nextUrl.protocol === "https:",
    sameSite: "lax",
    maxAge: 86400,
    path: "/",
  });
  return response;
}

// An old tab may still be open when another tab replaces the cookie. This
// header can only narrow access; the cookie always determines the account.
export function sessionChanged(request: NextRequest, userId: string | undefined) {
  const expected = request.headers.get("X-Acme-User");
  if (expected !== null && expected !== userId)
    return NextResponse.json({ error: "Session changed" }, { status: 409 });
}

export function sessionUser(request: NextRequest) {
  const session = getSession(request.cookies.get("session")?.value ?? "");
  const user = session && getUserById(session.userId);
  if (!user)
    return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  return sessionChanged(request, user.id) ?? registrationError(user) ?? user;
}
