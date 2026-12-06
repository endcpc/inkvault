/**
 * One username / password for everything: the web UI session login (notes + drive) and HTTP Basic
 * auth on WebDAV (/dav) and the drive API all check ADMIN_USERNAME / ADMIN_PASSWORD here, with the
 * same per-IP login throttling (worker/ratelimit.ts, D1 table login_attempts).
 */
import { safeEqualSecret, now } from "./util";
import { clearLoginFailures, loginRetryAfter, recordLoginFailure, type RLDb } from "./ratelimit";

export type CredentialCheck =
  | { ok: true; username: string }
  | { ok: false; status: 401; error: "invalid_credentials" }
  | { ok: false; status: 429; error: "too_many_attempts"; retryAfter: number }
  | { ok: false; status: 500; error: "server_misconfigured" };

export interface CredEnv {
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
}

/**
 * There is NO default username: ADMIN_USERNAME must be set explicitly (secret recommended), and
 * well-known names that brute-force tools try first are refused. Returns null when unusable, which
 * disables every login (web UI, drive API, WebDAV) until it is fixed.
 */
export const FORBIDDEN_USERNAMES = new Set(["admin", "administrator", "root", "user", "test", "guest", "inkvault"]);
export function configuredAdminUser(env: { ADMIN_USERNAME?: string }): string | null {
  const u = (env.ADMIN_USERNAME ?? "").trim();
  if (!u || FORBIDDEN_USERNAMES.has(u.toLowerCase())) return null;
  return u;
}

export async function checkAdminCredentials(
  env: CredEnv,
  db: RLDb,
  ip: string,
  username: string,
  password: string,
  ts = now(),
): Promise<CredentialCheck> {
  const adminUser = configuredAdminUser(env);
  const adminPass = env.ADMIN_PASSWORD;
  if (!adminUser || !adminPass) return { ok: false, status: 500, error: "server_misconfigured" };

  const retryAfter = await loginRetryAfter(db, ip, ts);
  if (retryAfter > 0) return { ok: false, status: 429, error: "too_many_attempts", retryAfter };

  const okUser = await safeEqualSecret(username.trim(), adminUser);
  const okPass = await safeEqualSecret(password, adminPass);
  if (!okUser || !okPass) {
    await recordLoginFailure(db, ip, ts);
    return { ok: false, status: 401, error: "invalid_credentials" };
  }
  return { ok: true, username: adminUser };
}

/** Successful interactive login: forget earlier failures of this IP. */
export async function onLoginSuccess(db: RLDb, ip: string): Promise<void> {
  await clearLoginFailures(db, ip);
}

/** Decode an `Authorization: Basic …` header (UTF-8 safe). */
export function parseBasicAuth(header: string | null | undefined): { username: string; password: string } | null {
  if (!header || !/^Basic\s+/i.test(header)) return null;
  let decoded: string;
  try {
    const bin = atob(header.replace(/^Basic\s+/i, "").trim());
    decoded = new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
  const i = decoded.indexOf(":");
  if (i < 0) return null;
  return { username: decoded.slice(0, i), password: decoded.slice(i + 1) };
}

export function clientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? "unknown";
}

export const BASIC_REALM = 'Basic realm="Inkvault", charset="UTF-8"';
