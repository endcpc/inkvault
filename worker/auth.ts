import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { Account } from "./session";
import {
  createSession,
  destroySession,
  readSessionToken,
  resolveAccount,
  sessionCookieHeader,
  SESSION_TTL_DAYS,
} from "./session";
import { newId, now } from "./util";
import { seedStarterNotes } from "./seed";
import { BASIC_REALM, checkAdminCredentials, configuredAdminUser, clientIp, onLoginSuccess, parseBasicAuth } from "./credentials";
import { ensureDriveBackupConfig } from "./drive-backup";

export type AppEnv = {
  Bindings: Env;
  Variables: { account: Account };
};

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const account = await resolveAccount(c.env.DB, readSessionToken(c));
  if (!account) return c.json({ error: "unauthorized" }, 401);
  c.set("account", account);
  await next();
});

/** The sole admin account row, if it exists (Basic-auth callers have no session to resolve). */
export async function adminAccount(env: Env): Promise<Account | null> {
  const user = configuredAdminUser(env);
  if (!user) return null;
  return env.DB.prepare(`SELECT id, username, role FROM accounts WHERE username = ?1`).bind(user).first<Account>();
}

/**
 * Drive API auth: the web session cookie, or HTTP Basic with the same ADMIN_USERNAME / ADMIN_PASSWORD
 * (for scripts, rclone-style tools and the smoke test). Failed Basic attempts are rate-limited per IP
 * exactly like the login form.
 */
export const requireAuthOrBasic = createMiddleware<AppEnv>(async (c, next) => {
  const session = await resolveAccount(c.env.DB, readSessionToken(c));
  if (session) {
    c.set("account", session);
    return next();
  }
  const basic = parseBasicAuth(c.req.header("authorization"));
  if (!basic) return c.json({ error: "unauthorized" }, 401);
  const check = await checkAdminCredentials(c.env, c.env.DB, clientIp(c.req.raw), basic.username, basic.password);
  if (!check.ok) {
    if (check.status === 429) {
      c.header("Retry-After", String(check.retryAfter));
      return c.json({ error: check.error, retry_after: check.retryAfter }, 429);
    }
    if (check.status === 401) c.header("WWW-Authenticate", BASIC_REALM);
    return c.json({ error: check.error }, check.status);
  }
  const account = (await adminAccount(c.env)) ?? { id: "", username: check.username, role: "admin" };
  c.set("account", account);
  return next();
});

export async function loadSettings(db: D1Database, accountId: string): Promise<Record<string, string>> {
  const { results } = await db
    .prepare(`SELECT key, value FROM settings WHERE account_id = ?1 AND key NOT LIKE 'sys:%'`)
    .bind(accountId)
    .all<{ key: string; value: string }>();
  const out: Record<string, string> = {};
  for (const row of results ?? []) out[row.key] = row.value;
  return out;
}

export const authRoutes = new Hono<AppEnv>();

authRoutes.post("/login", async (c) => {
  if (!c.env.ADMIN_PASSWORD) {
    return c.json({ error: "server_misconfigured", detail: "ADMIN_USERNAME / ADMIN_PASSWORD not set, or ADMIN_USERNAME is a forbidden default such as admin" }, 500);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const { username, password } = (body ?? {}) as { username?: unknown; password?: unknown };
  if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
    return c.json({ error: "missing_credentials" }, 400);
  }

  const db = c.env.DB;
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const check = await checkAdminCredentials(c.env, db, ip, username, password);
  if (!check.ok) {
    if (check.status === 429) {
      c.header("Retry-After", String(check.retryAfter));
      return c.json({ error: check.error, retry_after: check.retryAfter }, 429);
    }
    if (check.status === 500) return c.json({ error: "server_misconfigured", detail: "ADMIN_USERNAME / ADMIN_PASSWORD not set, or ADMIN_USERNAME is a forbidden default such as admin" }, 500);
    return c.json({ error: "invalid_credentials" }, 401);
  }
  await onLoginSuccess(db, ip);
  const adminUser = check.username;

  const ts = now();
  let account = await db
    .prepare(`SELECT id, username, role FROM accounts WHERE username = ?1`)
    .bind(adminUser)
    .first<Account>();
  let seeded = false;

  if (!account) {
    // First successful login creates the sole admin account and seeds the two
    // standard starter notes (正體中文 (zh-TW) + English).
    const id = newId();
    await db
      .prepare(`INSERT INTO accounts (id, username, role, created_at, last_login_at) VALUES (?1, ?2, 'admin', ?3, ?3)`)
      .bind(id, adminUser, ts)
      .run();
    await seedStarterNotes(db, id, ts);
    account = { id, username: adminUser, role: "admin" };
    await ensureDriveBackupConfig(db, id);
    seeded = true;
  } else {
    await db.prepare(`UPDATE accounts SET last_login_at = ?2 WHERE id = ?1`).bind(account.id, ts).run();
  }

  const token = await createSession(db, account.id, c.req.header("user-agent") ?? null);
  const hostname = new URL(c.req.url).hostname;
  c.header("Set-Cookie", sessionCookieHeader(hostname, token, SESSION_TTL_DAYS * 24 * 60 * 60));

  const settings = await loadSettings(db, account.id);
  return c.json({ account, settings, seeded });
});

authRoutes.post("/logout", async (c) => {
  await destroySession(c.env.DB, readSessionToken(c));
  const hostname = new URL(c.req.url).hostname;
  c.header("Set-Cookie", sessionCookieHeader(hostname, "", 0));
  return c.json({ ok: true });
});

authRoutes.get("/me", requireAuth, async (c) => {
  const account = c.get("account");
  const settings = await loadSettings(c.env.DB, account.id);
  return c.json({ account, settings });
});
