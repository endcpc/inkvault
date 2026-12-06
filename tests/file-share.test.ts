import { test } from "node:test";
import assert from "node:assert/strict";
import { req, makeEnv, basic, login, json } from "./helpers/app.ts";

async function putFile(env: ReturnType<typeof makeEnv>, path: string, body: string, type = "text/plain") {
  const r = await req(env, `/dav${path.split("/").map(encodeURIComponent).join("/")}`, {
    method: "PUT",
    headers: { authorization: basic(), "content-type": type },
    body,
  });
  assert.ok(r.status === 201 || r.status === 204, `PUT ${path} -> ${r.status}`);
}

test("file share: open link (no password, no expiry), direct link (no landing page), rename-safe, stop sharing", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  await putFile(env, "/報告.txt", "hello 墨庫");

  assert.deepEqual((await json(env, cookie, "GET", "/api/drive/share?path=%2F%E5%A0%B1%E5%91%8A.txt")).data, { share: null });
  const made = await json(env, cookie, "POST", "/api/drive/share", { path: "/報告.txt" });
  assert.equal(made.status, 201);
  const s = made.data.share;
  assert.match(s.url, /^\/d\/[0-9a-f]{24}\/%E5%A0%B1%E5%91%8A\.txt$/);
  assert.equal(s.has_passphrase, false);
  assert.equal(s.expires_at, null);

  // public, no cookie: always the file itself, even for a browser (no landing page)
  const page = await req(env, s.url, { headers: { accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/plain/);
  assert.match(page.headers.get("content-disposition") ?? "", /^inline/);
  assert.equal(await page.text(), "hello 墨庫");
  const short = await req(env, `/d/${s.slug}`);
  assert.equal(await short.text(), "hello 墨庫");
  const part = await req(env, s.url, { headers: { range: "bytes=0-4" } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), "hello");
  const dl = await req(env, `${s.url}?dl=1`);
  assert.match(dl.headers.get("content-disposition") ?? "", /^attachment/);

  // rename keeps the link
  assert.equal((await json(env, cookie, "POST", "/api/drive/move", { from: "/報告.txt", to: "/新名字.txt" })).status, 200);
  assert.equal(await (await req(env, s.url)).text(), "hello 墨庫");
  const list = await json(env, cookie, "GET", "/api/drive/shares");
  assert.equal(list.data.shares[0].path, "/新名字.txt");
  assert.ok(list.data.shares[0].url.endsWith("/%E6%96%B0%E5%90%8D%E5%AD%97.txt")); // url follows the new name

  // other drive files are not reachable through the link
  assert.equal((await req(env, `/d/${s.slug}/../../dav/`)).status, 401); // can't climb out of the link
  assert.equal(await (await req(env, `/d/${s.slug}/anything-else.txt`)).text(), "hello 墨庫"); // name part is cosmetic

  // stop sharing
  assert.equal((await json(env, cookie, "POST", "/api/drive/unshare", { path: "/新名字.txt" })).status, 200);
  assert.equal((await req(env, s.url)).status, 404);

  // folders cannot be shared; owner routes need auth
  await json(env, cookie, "POST", "/api/drive/mkdir", { path: "/dir" });
  assert.equal((await json(env, cookie, "POST", "/api/drive/share", { path: "/dir" })).status, 400);
  assert.equal((await req(env, "/api/drive/share", { method: "POST", body: "{}" })).status, 401);
});

test("file share: optional password and expiry", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  await putFile(env, "/secret.txt", "top");
  const s = (await json(env, cookie, "POST", "/api/drive/share", { path: "/secret.txt", passphrase: "pw-123", expires_in_days: 7 })).data.share;
  assert.equal(s.has_passphrase, true);
  assert.ok(s.expires_at > Date.now());

  assert.equal((await req(env, s.url)).status, 401);
  const gate = await req(env, s.url, { headers: { accept: "text/html" } });
  assert.equal(gate.status, 401);
  assert.ok((await gate.text()).includes('name="passphrase"'));
  const form = (pass: string, next = s.url) =>
    req(env, `/d/${s.slug}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" },
      body: `passphrase=${pass}&next=${encodeURIComponent(next)}`,
    });
  assert.equal((await form("wrong")).status, 401);
  const ok = await form("pw-123");
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), s.url); // back to the file itself
  const c = (ok.headers.get("set-cookie") ?? "").split(";")[0];
  assert.equal(await (await req(env, s.url, { headers: { cookie: c } })).text(), "top");
  // the return target can never leave this link
  assert.equal((await form("pw-123", "https://evil.example/")).headers.get("location"), `/d/${s.slug}`);

  // re-sharing replaces the link (old one dies) and can drop the password
  const s2 = (await json(env, cookie, "POST", "/api/drive/share", { path: "/secret.txt" })).data.share;
  assert.notEqual(s2.slug, s.slug);
  assert.equal(s2.has_passphrase, false);
  assert.equal((await req(env, s.url)).status, 404);
  assert.equal(await (await req(env, s2.url)).text(), "top");

  // expired
  await env.DRIVE_DB.prepare("UPDATE file_shares SET expires_at = 1").bind().run();
  assert.equal((await req(env, s2.url)).status, 410);
  assert.equal((await json(env, cookie, "POST", "/api/drive/share", { path: "/secret.txt", expires_in_days: 0 })).status, 400);
});
