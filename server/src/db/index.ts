import { drizzle } from "drizzle-orm/bun-sqlite";
import { Database } from "bun:sqlite";
import * as schema from "./schema";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { env } from "@/env";

// SQLite makes the file but not the folder: a first start in a data folder that isn't there yet would fail to open it
const file = env.DATABASE_URL.replace(/^file:/, "");
if (file !== ":memory:" && file !== "") mkdirSync(dirname(file), { recursive: true });
const sqlite = new Database(env.DATABASE_URL, { create: true });
sqlite.exec("PRAGMA journal_mode = WAL;");
sqlite.exec("PRAGMA foreign_keys = ON;");

export const db = drizzle(sqlite, { schema });
export type DB = typeof db;
