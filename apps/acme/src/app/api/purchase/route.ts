import { type NextRequest, NextResponse } from "next/server";
import {
  paymentInputSchema,
  PaymentConflict,
  recordDemoPayment,
} from "@/lib/refref-server";
import { sessionUser } from "../session";

export async function POST(request: NextRequest) {
  const user = sessionUser(request);
  if (user instanceof NextResponse) return user;
  const input = paymentInputSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!input.success)
    return NextResponse.json({ error: "Invalid purchase" }, { status: 400 });
  try {
    return NextResponse.json(await recordDemoPayment(user, input.data));
  } catch (error) {
    if (error instanceof PaymentConflict)
      return NextResponse.json(
        { error: "Request ID already in use for another purchase" },
        { status: 409 },
      );
    return NextResponse.json(
      { error: "Purchase intake pending. Retry the same requestId." },
      { status: 503 },
    );
  }
}
