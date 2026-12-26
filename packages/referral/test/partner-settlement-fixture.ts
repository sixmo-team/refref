import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { drizzle } from "drizzle-orm/postgres-js";
import { onTestFinished } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantProject } from "../../coredb/test/tenant-world.js";
import type { Principal } from "../src/service.js";

export async function settlementFixture() {
  const cluster = await startPostgres();
  onTestFinished(() => cluster.close());
  const db = drizzle(await migratedDatabase(cluster, "settlement"), { schema });
  const world = await createTenantWorld(db.$client);
  const { workspaceA: workspaceId, users, p1 } = world;
  const actor: Principal = { workspaceId, id: users.adminA.userId, kind: "user" };
  const other: Principal = { workspaceId, id: users.ownerA.userId, kind: "user" };
  const userId = users.memberA.userId;
  const scope = await settlementAccount(db, p1, userId);
  return { db, world, actor, other, userId, ...scope, reconnect: () => drizzle(cluster.connect("settlement"), { schema }) };
}

export async function settlementAccount(db: DBType, project: TenantProject, userId: string) {
  const { projectId, programId, referrerParticipantId: participantId } = project;
  const account = { projectId, participantId };
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.owner).values({ ...account, userId, verifiedBy: userId });
  await db.insert(p.program).values({ projectId, id: programId, name: "Historical", templateId: "single-sided", mode: "classic", status: "active" });
  const credit = { ...account, programId, currency: "RUB" as const, type: "cash", initialStatus: "approved" };
  const request = { projectId, amountMinor: "100", currency: "RUB" as const, idempotencyKey: "one",
    recipient: { name: "Test recipient", details: "private test details" } };
  return { ...account, programId, credit, request };
}
