import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";

export * from "./schema.js";
export { eq, inArray, and, desc, sql, isNull, gte } from "drizzle-orm";
export type { SQL } from "drizzle-orm";

export type Db = ReturnType<typeof drizzle>;

/** Tests only (`@tell/db/testing`): a database every getDb() call returns instead of Neon, whatever the url. */
let testDb: Db | null = null;
export function setDbForTests(db: unknown | null): void { testDb = db as Db | null; }

export function getDb(url = process.env.DATABASE_URL): Db {
  if (testDb) return testDb;
  if (!url) throw new Error("DATABASE_URL is not set");
  return drizzle(neon(url));
}
