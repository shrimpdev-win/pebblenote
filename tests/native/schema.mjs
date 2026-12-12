// The current database schema is the number of migration files, so harness checks follow new
// migrations instead of pinning a number that silently goes stale (PRD-0.2 A-10).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src-tauri/src/db/migrations");

export const LATEST_SCHEMA = fs.readdirSync(migrations).filter((name) => name.endsWith(".sql")).length;
