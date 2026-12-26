import { NextRequest, NextResponse } from "next/server";
import { getRefRefConfig } from "@/lib/refref-runtime-config";
import { revokeRefRefReward } from "@/lib/refref-server";
import {
  applyRefRefEvent,
  parseRefRefEvent,
} from "@/lib/refref-webhook";
import { verifyRefRefSignature } from "@/lib/webhook-signature";

/**
 * Receives RefRef webhook events. It verifies the Standard Webhooks
 * signature on the raw body before it reads the event, and grants
 * idempotently on the Reward ID, because a delivery can repeat.
 */
export async function POST(request: NextRequest) {
  let config;
  try {
    config = getRefRefConfig();
  } catch {
    return NextResponse.json({ error: "Demo configuration unavailable" }, { status: 503 });
  }
  if (!config.webhookSecret)
    return NextResponse.json(
      { error: "Webhooks are not configured" },
      { status: 503 },
    );
  const rawBody = new Uint8Array(await request.arrayBuffer());
  const id = request.headers.get("webhook-id");
  if (
    !id || !verifyRefRefSignature(
      rawBody,
      {
        id,
        timestamp: request.headers.get("webhook-timestamp"),
        signature: request.headers.get("webhook-signature"),
      },
      config.webhookSecret,
    )
  )
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  const event = parseRefRefEvent(rawBody);
  if (!event)
    return NextResponse.json({ error: "Not an event" }, { status: 400 });
  return new NextResponse(null, {
    status: await applyRefRefEvent(event, config, id, revokeRefRefReward),
  });
}
