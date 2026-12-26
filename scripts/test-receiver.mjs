import { createServer } from "node:https";
import { isUtf8 } from "node:buffer";
import { verifyRefRefSignature } from "../apps/acme/src/lib/webhook-signature.ts";

/** Test network only. No public readback route or file containing deliveries. */
export function testReceiver({ key, cert }, secret) {
  if (!/^whsec_[A-Za-z0-9+/]{32,}={0,2}$/.test(secret)) throw new Error("Invalid test secret");
  let status = 202;
  const deliveries = [];
  const server = createServer({ key, cert, minVersion: "TLSv1.2", requestTimeout: 5000 }, async (req, res) => {
    const end = code => res.writeHead(code, { "cache-control": "no-store" }).end();
    if (req.url !== "/events" || req.method !== "POST") return end(404);
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 256 * 1024) return end(413);
        chunks.push(chunk);
      }
    } catch {
      return res.destroy();
    }
    const bytes = Buffer.concat(chunks, size);
    if (!isUtf8(bytes)) return end(400);
    const body = bytes.toString("utf8");
    const id = req.headers["webhook-id"];
    const timestamp = req.headers["webhook-timestamp"];
    const signature = req.headers["webhook-signature"];
    if (!verifyRefRefSignature(body, { id, timestamp, signature }, secret)) return end(401);
    try {
      if (JSON.parse(body)?.id !== id) return end(400);
    } catch {
      return end(400);
    }
    if (deliveries.length >= 100) return end(503);
    deliveries.push({ id, status, body });
    return end(status);
  });
  return {
    server,
    take: () => deliveries.splice(0),
    respond(code) {
      if (![200, 202, 409, 429, 503].includes(code)) throw new RangeError("Unexpected receiver response");
      status = code;
    },
  };
}
