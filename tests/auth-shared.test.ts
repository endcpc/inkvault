import { test } from "node:test";
import assert from "node:assert/strict";
import { req, makeEnv, basic, login, json, PASSWORD, TEST_USER } from "./helpers/app.ts";
import { LOGIN_MAX_FAILURES } from "../worker/ratelimit.ts";
import { parseBasicAuth } from "../worker/credentials.ts";

test("one ADMIN_USERNAME / ADMIN_PASSWORD for web session, drive API and WebDAV", async () => {
  const env = makeEnv();
  // no credentials → challenge (WebDAV) / 401 (API)
  let r = await req(env, "/dav/", { method: "PROPFIND" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /Basic realm="Inkvault"/);
  assert.equal((await req(env, "/api/drive/list?path=/")).status, 401);
  assert.equal((await req(env, "/api/notes")).status, 401);

  // web session works for notes AND drive
  const cookie = await login(env);
  assert.equal((await json(env, cookie, "GET", "/api/notes")).status, 200);
  assert.equal((await json(env, cookie, "GET", "/api/drive/list?path=/")).status, 200);

  // same credentials over Basic work for WebDAV and the drive API
  assert.equal((await req(env, "/dav/", { method: "PROPFIND", headers: { Authorization: basic() } })).status, 207);
  assert.equal((await req(env, "/api/drive/usage", { headers: { Authorization: basic() } })).status, 200);
  // wrong password / wrong user rejected
  assert.equal((await req(env, "/dav/", { method: "PROPFIND", headers: { Authorization: basic(TEST_USER, "nope") } })).status, 401);
  assert.equal((await req(env, "/dav/", { method: "PROPFIND", headers: { Authorization: basic("root", PASSWORD) } })).status, 401);
  // Basic is NOT accepted for the notes API (session only, as before)
  assert.equal((await req(env, "/api/notes", { headers: { Authorization: basic() } })).status, 401);
  // AUTH_USER / AUTH_PASSWORD from d1-driver are gone: setting them grants nothing
  const env2 = makeEnv({ AUTH_USER: "x", AUTH_PASSWORD: "y" });
  assert.equal((await req(env2, "/dav/", { method: "PROPFIND", headers: { Authorization: basic("x", "y") } })).status, 401);
});

test("failed Basic attempts share the login rate limiter (locks WebDAV and the login form)", async () => {
  const env = makeEnv();
  const ip = "203.0.113.9";
  for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
    const r = await req(env, "/dav/", { method: "PROPFIND", headers: { Authorization: basic(TEST_USER, "bad" + i) }, ip });
    assert.equal(r.status, 401);
  }
  let r = await req(env, "/dav/", { method: "PROPFIND", headers: { Authorization: basic() }, ip });
  assert.equal(r.status, 429, "even the right password is refused while locked");
  assert.ok(Number(r.headers.get("retry-after")) > 0);
  r = await req(env, "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: TEST_USER, password: PASSWORD }),
    ip,
  });
  assert.equal(r.status, 429, "web login is locked for the same IP");
  // challenge requests without credentials never count as failures
  const env3 = makeEnv();
  for (let i = 0; i < LOGIN_MAX_FAILURES + 2; i++) await req(env3, "/dav/", { method: "PROPFIND", ip });
  assert.equal((await req(env3, "/dav/", { method: "PROPFIND", headers: { Authorization: basic() }, ip })).status, 207);
  // other IPs unaffected
  assert.equal((await req(env, "/dav/", { method: "PROPFIND", headers: { Authorization: basic() }, ip: "198.51.100.1" })).status, 207);
});

test("Basic header parsing is UTF-8 safe", () => {
  const h = "Basic " + Buffer.from("管理員:密碼:含冒號").toString("base64");
  assert.deepEqual(parseBasicAuth(h), { username: "管理員", password: "密碼:含冒號" });
  assert.equal(parseBasicAuth("Bearer x"), null);
  assert.equal(parseBasicAuth("Basic !!!"), null);
});

test("no default username: unset or well-known names (admin, root…) disable every login", async () => {
  for (const name of [undefined, "", "admin", "Admin", "root", "administrator"]) {
    const env = makeEnv();
    (env as any).ADMIN_USERNAME = name;
    const u = name || "admin";
    const web = await req(env, "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: u, password: PASSWORD }),
    });
    assert.equal(web.status, 500, `web login must be refused for ADMIN_USERNAME=${JSON.stringify(name)}`);
    const dav = await req(env, "/dav/", { method: "PROPFIND", headers: { Authorization: basic(u, PASSWORD) } });
    assert.equal(dav.status, 500, `WebDAV must be refused for ADMIN_USERNAME=${JSON.stringify(name)}`);
  }
});
