import { test } from "node:test";
import assert from "node:assert/strict";
import { req, makeEnv, basic } from "./helpers/app.ts";

const B = "http://localhost";
const auth = { Authorization: basic() };

test("WebDAV verbs end to end (OPTIONS PROPFIND PROPPATCH GET HEAD PUT MKCOL DELETE MOVE COPY LOCK UNLOCK)", async () => {
  const env = makeEnv();
  const dav = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    req(env, path, { method, headers: { ...auth, ...headers }, body });

  let r = await dav("OPTIONS", "/dav/");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("DAV"), "1, 2");
  assert.match(r.headers.get("Allow") ?? "", /PROPFIND/);

  assert.equal((await dav("MKCOL", "/dav/docs")).status, 201);
  assert.equal((await dav("MKCOL", "/dav/docs")).status, 405);
  assert.equal((await dav("MKCOL", "/dav/missing/kid")).status, 409);

  assert.equal((await dav("PUT", "/dav/docs/hello.txt", { "content-type": "text/plain" }, "hello from webdav")).status, 201);
  assert.equal((await dav("PUT", "/dav/docs/hello.txt", {}, "v2 content")).status, 204);
  assert.equal((await dav("PUT", "/dav/auto/created/parents.txt", {}, "x")).status, 201, "PUT auto-creates parents");

  r = await dav("GET", "/dav/docs/hello.txt");
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "v2 content");
  r = await dav("GET", "/dav/docs/hello.txt", { Range: "bytes=3-6" });
  assert.equal(r.status, 206);
  assert.equal(await r.text(), "cont");
  assert.equal(r.headers.get("content-range"), "bytes 3-6/10");
  r = await dav("HEAD", "/dav/docs/hello.txt");
  assert.equal(r.headers.get("content-length"), "10");
  assert.equal(await r.text(), "");

  r = await dav("PROPFIND", "/dav/", { Depth: "1" });
  assert.equal(r.status, 207);
  const xml = await r.text();
  assert.match(xml, /<D:href>\/dav\/docs\/<\/D:href>/);
  assert.match(xml, /<D:collection\/>/);
  r = await dav("PROPFIND", "/dav/docs/hello.txt", { Depth: "0" });
  assert.match(await r.text(), /<D:getcontentlength>10<\/D:getcontentlength>/);
  assert.equal((await dav("PROPFIND", "/dav/", { Depth: "infinity" })).status, 403);
  assert.equal((await dav("PROPFIND", "/dav/nope")).status, 404);

  assert.equal((await dav("PROPPATCH", "/dav/docs/hello.txt", {}, "<propertyupdate/>")).status, 207);
  r = await dav("LOCK", "/dav/lock.txt", { Timeout: "Second-60" }, "<lockinfo/>");
  assert.equal(r.status, 201);
  assert.match(r.headers.get("Lock-Token") ?? "", /opaquelocktoken:/);
  assert.equal((await dav("UNLOCK", "/dav/lock.txt", { "Lock-Token": "<opaquelocktoken:x>" })).status, 204);

  assert.equal((await dav("MOVE", "/dav/docs/hello.txt", { Destination: `${B}/dav/docs/greet.txt` })).status, 201);
  assert.equal(await (await dav("GET", "/dav/docs/greet.txt")).text(), "v2 content");
  assert.equal((await dav("COPY", "/dav/docs", { Destination: `${B}/dav/docs-backup` })).status, 201);
  assert.equal((await dav("COPY", "/dav/docs/greet.txt", { Destination: `${B}/dav/docs-backup/greet.txt`, Overwrite: "F" })).status, 412);
  assert.equal((await dav("COPY", "/dav/docs/greet.txt", { Destination: `${B}/dav/docs-backup/greet.txt` })).status, 204);
  assert.equal((await dav("MOVE", "/dav/docs-backup", { Destination: "https://evil.example/dav/x" })).status, 502);
  assert.equal((await dav("MOVE", "/dav/docs", { Destination: `${B}/dav/docs/inner` })).status, 403);

  assert.equal((await dav("DELETE", "/dav/docs-backup")).status, 204);
  assert.equal((await dav("GET", "/dav/docs-backup/greet.txt")).status, 404);
  assert.equal((await dav("DELETE", "/dav/")).status, 403);
  assert.equal((await dav("PATCH", "/dav/docs")).status, 405);
});

test("WebDAV keeps the hidden staging area unreachable and percent-decodes names (正體中文)", async () => {
  const env = makeEnv();
  const name = encodeURIComponent("筆記 測試.txt");
  assert.equal((await req(env, `/dav/${name}`, { method: "PUT", headers: auth, body: "中文" })).status, 201);
  const r = await req(env, "/dav/", { method: "PROPFIND", headers: { ...auth, Depth: "1" } });
  assert.ok((await r.text()).includes(`/dav/${name}`));
  assert.equal((await req(env, "/dav/.__stage__/", { method: "PROPFIND", headers: auth })).status, 404);
});
