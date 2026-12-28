import { Context, Effect, Layer, type Result } from "effect";
import postgres from "postgres";
import { createDb, type DBType } from "./index.js";

export class Database extends Context.Service<Database, DBType>()(
  "@refref/coredb/Database",
) {}

export type DatabaseRunner = <A, E>(service: Effect.Effect<A, E, Database>) => Promise<Result.Result<A, E>>;

/** One immutable database context per server. Typed failures are data; defects reject. */
export function databaseRunner(db: DBType): DatabaseRunner {
  const run = Effect.runPromiseWith(Database.context(db));
  return service => run(Effect.result(service));
}

/**
 * Owns a Postgres client for the layer's scope.
 * Connections open on the first query. Shutdown allows pending queries five
 * seconds to finish before Postgres.js destroys the connections.
 */
export function databaseLayer(databaseUrl: string) {
  return Layer.effect(
    Database,
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => postgres(databaseUrl)),
        (client) => Effect.promise(() => client.end({ timeout: 5 })),
      ),
      createDb,
    ),
  );
}
