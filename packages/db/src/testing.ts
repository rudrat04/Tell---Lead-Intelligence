/**
 * An in-process Postgres for tests (PGlite + pgvector), migrated with the same SQL files production runs, and wired so
 * every getDb() returns it (setDbForTests). Used by the replay day (evals/replay.test.ts). Never imported by runtime code.
 */
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS_DIR } from "./migrate.js";
import { setDbForTests } from "./index.js";

export interface TestDb { pg: PGlite; db: ReturnType<typeof drizzle>; close: () => Promise<void> }

export async function startTestDb(): Promise<TestDb> {
  const pg = await PGlite.create({ extensions: { vector } });
  const db = drizzle(pg);
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  setDbForTests(db);
  return { pg, db, close: async () => { setDbForTests(null); await pg.close(); } };
}
