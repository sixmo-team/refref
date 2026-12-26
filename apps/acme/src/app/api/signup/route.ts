import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createUser, getUserByEmail, verifyPassword } from "@/lib/state";
import { registerAcmeSignup, RegistrationConflict } from "@/lib/refref-server";
import { registrationError, startSession } from "../session";

const input = z.object({
  name: z.string().trim().min(1),
  email: z.string().trim().pipe(z.email()),
  password: z.string().min(1),
});

export async function POST(request: NextRequest) {
  const body = input.safeParse(await request.json().catch(() => null));
  if (!body.success)
    return NextResponse.json(
      { error: "Name, email, and password are required" },
      { status: 400 },
    );
  const { name, email, password } = body.data;
  const previous = getUserByEmail(email);
  if (previous && !verifyPassword(previous, password))
    return NextResponse.json(
      { error: "Invalid email or password" },
      { status: 401 },
    );
  if (previous?.refref)
    return registrationError(previous) ?? NextResponse.json(
      { error: "User with this email already exists. Please log in." },
      { status: 400 },
    );

  const user = previous ?? createUser(email, password, name);
  const handle = request.headers.has("X-Acme-Skip-Handle")
    ? undefined
    : request.cookies.get("refref_handle")?.value;
  try {
    await registerAcmeSignup(user, handle);
  } catch (error) {
    if (error instanceof RegistrationConflict)
      return NextResponse.json({ error: "Demo registration changed" }, { status: 409 });
    return NextResponse.json(
      { error: "Signup not confirmed. Retry with the same email and password." },
      { status: 503 },
    );
  }
  return startSession(request, user, 201);
}
