import { app } from "../../worker/app.ts";
import { makeEnv, basic, PASSWORD, TEST_USER } from "./d1.ts";
export { TEST_USER };

export { app, makeEnv, basic, PASSWORD };

export type TestEnv = ReturnType<typeof makeEnv>;

export function req(env: TestEnv, path: string, init: RequestInit & { ip?: string } = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", init.ip ?? "10.0.0.1");
  return app.request(path, { ...init, headers }, env);
}

/** Sign in through the web login form; returns the session Cookie header value. */
export async function login(env: TestEnv, password = PASSWORD, ip = "10.0.0.1"): Promise<string> {
  const r = await req(env, "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: TEST_USER, password }),
    ip,
  });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${await r.text()}`);
  const set = r.headers.get("set-cookie") ?? "";
  return set.split(";")[0];
}

export async function json(env: TestEnv, cookie: string, method: string, path: string, body?: unknown) {
  const r = await req(env, path, {
    method,
    headers: { cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: r.status, data, headers: r.headers };
}
