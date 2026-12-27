import { schema } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { Webhook } from "standardwebhooks";
import { expect, it, vi } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import {
  createWorkspaceProject,
  migratedDatabase,
} from "../../coredb/test/tenant-world.js";
import { webhookTransportFromEnv } from "../src/webhook-origins.js";
import {
  createWebhookEndpoint,
  sendWebhookTest,
  subscribeWebhookEndpoint,
  type WebhookTransport,
} from "../src/webhooks.js";

it("noImplicitDelivery: checks subscription and rechecks the current origin before DNS", async () => {
  const cluster = await startPostgres();
  try {
    const client = await migratedDatabase(cluster, "webhook_egress");
    const db = drizzle(client, { schema });
    const { workspaceId, projectId } = await createWorkspaceProject(client, "outbound");
    const actor = { workspaceId, environment: "live", kind: "api_key", id: "local" } as const;
    const origin = "https://receiver.example.test:8443";
    const input = { projectId, url: `${origin}/refref`, eventTypes: ["reward.earned"] };
    const provide = Effect.provideService(Database, db);
    const disabled = webhookTransportFromEnv([], false);
    const refusal = await Effect.runPromise(
      subscribeWebhookEndpoint(actor, input, disabled).pipe(
        Effect.match({ onFailure: (e) => e.code, onSuccess: () => "created" }),
        provide,
      ),
    );
    expect(refusal).toBe("invalid");
    const permitted = webhookTransportFromEnv([origin], false);
    const endpoint = await Effect.runPromise(createWebhookEndpoint(actor, input, permitted).pipe(provide));
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const send = vi.fn<NonNullable<WebhookTransport["send"]>>(async () => 204);
    const run = (policy: WebhookTransport) => Effect.runPromise(
      sendWebhookTest(actor, {
        projectId, endpointId: endpoint.id, eventType: "reward.earned",
      }, { ...policy, resolve, send }).pipe(provide),
    );
    for (const policy of [disabled, webhookTransportFromEnv(["https://receiver.example.test"], true)]) {
      expect(await run(policy)).toMatchObject({ ok: false, statusCode: null });
    }
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockResolvedValueOnce(["93.184.216.34", "::ffff:127.0.0.1"]);
    expect(await run(permitted)).toMatchObject({ ok: false, statusCode: null });
    expect(send).not.toHaveBeenCalled();
    expect(await run(permitted)).toMatchObject({ ok: true, statusCode: 204 });
    expect(send).toHaveBeenCalledTimes(1);
    const [{ headers, body, url }] = send.mock.calls[0]!;
    expect(url.href).toBe(input.url);
    expect(new Webhook(endpoint.secret).verify(body, headers)).toMatchObject({ type: "reward.earned" });
  } finally {
    await cluster.close();
  }
}, 60_000);
