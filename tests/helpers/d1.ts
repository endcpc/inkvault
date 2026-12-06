/**
 * A small D1Database look-alike over node:sqlite, schema = the REAL migration files. Enough of the
 * D1 API (prepare/bind/first/all/run/batch) to run the Worker's routes in-process under `npm test`.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

type Val = string | number | bigint | null | Uint8Array;

function conv(v: unknown): Val {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return v as Val;
}

const isReader = (q: string) => /^\s*(SELECT|WITH|PRAGMA)/i.test(q) || /\bRETURNING\b/i.test(q);

class Stmt {
  sql: DatabaseSync;
  q: string;
  params: Val[];
  constructor(sql: DatabaseSync, q: string, params: Val[] = []) {
    this.sql = sql;
    this.q = q;
    this.params = params;
  }
  bind(...v: unknown[]) {
    return new Stmt(this.sql, this.q, v.map(conv));
  }
  private prep() {
    return this.sql.prepare(this.q);
  }
  async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
    const row = this.prep().get(...(this.params as never[])) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T = Record<string, unknown>>() {
    return { results: (this.prep().all(...(this.params as never[])) as T[]).map((r) => ({ ...r })) as T[], success: true, meta: {} };
  }
  async run() {
    if (isReader(this.q)) {
      const results = this.prep().all(...(this.params as never[]));
      return { results, success: true, meta: { changes: results.length } };
    }
    const r = this.prep().run(...(this.params as never[]));
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async raw() {
    return (this.prep().all(...(this.params as never[])) as Record<string, unknown>[]).map((r) => Object.values(r));
  }
  /** Synchronous execution used inside batch transactions. */
  exec() {
    if (isReader(this.q)) return { results: this.prep().all(...(this.params as never[])).map((r) => ({ ...(r as object) })), success: true, meta: {} };
    const r = this.prep().run(...(this.params as never[]));
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  }
}

export class FakeD1 {
  sql: DatabaseSync;
  queries = 0;
  constructor(migrationDirs: string[] = []) {
    this.sql = new DatabaseSync(":memory:");
    this.sql.exec("PRAGMA foreign_keys=ON");
    for (const dir of migrationDirs) {
      const url = new URL(`../../${dir}/`, import.meta.url);
      for (const f of readdirSync(url).filter((x) => x.endsWith(".sql")).sort()) {
        this.sql.exec(readFileSync(new URL(f, url), "utf8"));
      }
    }
  }
  prepare(q: string) {
    this.queries++;
    return new Stmt(this.sql, q);
  }
  async batch(stmts: Stmt[]) {
    this.sql.exec("BEGIN");
    try {
      const out = stmts.map((s) => s.exec());
      this.sql.exec("COMMIT");
      return out;
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
  }
  async exec(q: string) {
    this.sql.exec(q);
    return { count: 1, duration: 0 };
  }
}

export function asD1(db: FakeD1): D1Database {
  return db as unknown as D1Database;
}

export const PASSWORD = "test-password-123";
export const TEST_USER = "ink-owner-test";

/** Env for the whole Worker app, with both databases migrated. */
export function makeEnv(extra: Record<string, unknown> = {}) {
  const DB = new FakeD1(["migrations"]);
  const DRIVE_DB = new FakeD1(["drive-migrations"]);
  const env = {
    DB,
    DRIVE_DB,
    ADMIN_USERNAME: TEST_USER,
    ADMIN_PASSWORD: PASSWORD,
    APP_VERSION: "test",
    ENABLE_MCP_OAUTH: "false",
    DRIVE_MAX_FILE_MB: "50",
    DRIVE_BACKUP_KEEP: "3",
    SYNC_HUB: { idFromName: () => "id", get: () => ({ notify: async () => undefined }) },
    ...extra,
  };
  return env as typeof env & Env;
}

export const basic = (user = TEST_USER, pass = PASSWORD) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
