import { type NextRequest, NextResponse } from "next/server";
import { widgetToken } from "@/lib/refref-server";
import { sessionUser } from "../../session";

export async function GET(request: NextRequest) {
  const user = sessionUser(request);
  if (user instanceof NextResponse) return user;
  try {
    return NextResponse.json(await widgetToken(user), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json(
      { error: "Widget unavailable" },
      { status: 503 },
    );
  }
}
