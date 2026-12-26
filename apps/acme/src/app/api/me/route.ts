import { type NextRequest, NextResponse } from "next/server";
import { bonusStorage } from "@/lib/storage";
import { sessionUser } from "../session";

export function GET(request: NextRequest) {
  const user = sessionUser(request);
  if (user instanceof NextResponse) return user;
  return NextResponse.json(
    {
      user: { id: user.id, email: user.email, name: user.name },
      storageBonusMb: bonusStorage(user.id),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
