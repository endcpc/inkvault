import { test } from "node:test";
import assert from "node:assert/strict";
import { req, makeEnv, basic, login, json, type TestEnv } from "./helpers/app.ts";
import { PIECE_MAX } from "../worker/drive/store.ts";
import { rewriteDriveLinks } from "../worker/shares.ts";
import { mediaKind } from "../worker/media.ts";

/** What the editor does: attach-init → 4 MiB pieces → finish. */
async function attach(env: TestEnv, cookie: string, noteId: string, name: string, data: Uint8Array, mime: string) {
  const init = await json(env, cookie, "POST", "/api/drive/attach-init", { note_id: noteId, name, size: data.length, mime });
  assert.equal(init.status, 200, JSON.stringify(init.data));
  for (let seq = 0; seq * PIECE_MAX < data.length || (seq === 0 && data.length === 0); seq++) {
    const r = await req(env, `/api/drive/upload-piece?id=${init.data.id}&seq=${seq}`, {
      method: "POST",
      headers: { cookie },
      body: data.slice(seq * PIECE_MAX, (seq + 1) * PIECE_MAX),
    });
    assert.equal(r.status, 200);
  }
  const fin = await json(env, cookie, "POST", "/api/drive/upload-finish", { id: init.data.id, size: data.length });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  return fin.data as { uid: string; url: string; path: string; name: string; mime: string };
}

test("note attachment flow: >5 MB chunked upload into /筆記附件/, stable URL, refs, protected delete, rename-safe", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  const note = (await json(env, cookie, "POST", "/api/notes", { title: "旅行 / 計畫", content: "" })).data.note;

  const big = new Uint8Array(6 * 1024 * 1024 + 123).map((_, i) => i & 0xff); // above notetion's old 5 MB cap
  const vid = await attach(env, cookie, note.id, "clip (1).mp4", big, "video/mp4");
  assert.match(vid.path, /^\/筆記附件\/clip \(1\)\.mp4$/, "straight into the shared folder, no per-note sub-folder");
  assert.equal(vid.url, `/api/drive/file/${vid.uid}/clip%20%281%29.mp4`, "parentheses escaped so the markdown link is valid");
  const img = await attach(env, cookie, note.id, "photo.png", new Uint8Array([137, 80, 78, 71]), "image/png");
  const again = await attach(env, cookie, note.id, "photo.png", new Uint8Array([1]), "image/png");
  assert.match(again.path, /photo \(2\)\.png$/, "same name gets a free variant, never overwrites");
  const other = (await json(env, cookie, "POST", "/api/notes", { title: "另一則", content: "" })).data.note;
  const fromOther = await attach(env, cookie, other.id, "photo.png", new Uint8Array([2]), "image/png");
  assert.equal(fromOther.path, "/筆記附件/photo (3).png", "other notes share the same folder");
  const sub = (await json(env, cookie, "GET", "/api/drive/list?path=%2F%E7%AD%86%E8%A8%98%E9%99%84%E4%BB%B6")).data.items;
  assert.ok(sub.every((i: { type: string }) => i.type === "file"), "no per-note sub-folders");

  // the editor inserts markdown and autosaves the note
  const content = `![clip](${vid.url})\n![photo](${img.url})\n[📎 doc](/api/drive/file/${again.uid}/photo%20%282%29.png)`;
  const saved = await json(env, cookie, "PATCH", `/api/notes/${note.id}`, { content, base_version: note.version });
  assert.equal(saved.status, 200);

  // served by stable id, with Range for video players
  let r = await req(env, vid.url, { headers: { cookie } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "video/mp4");
  assert.equal((await r.arrayBuffer()).byteLength, big.length);
  r = await req(env, vid.url, { headers: { cookie, Range: "bytes=4194300-4194309" } });
  assert.equal(r.status, 206);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), big.slice(4194300, 4194310));
  assert.equal((await req(env, vid.url)).status, 401, "private without a session");

  // Drive view sees the attachments and their reference counts
  const folder = vid.path.slice(0, vid.path.lastIndexOf("/"));
  const list = await json(env, cookie, "GET", `/api/drive/list?path=${encodeURIComponent(folder)}`);
  const byName = Object.fromEntries(list.data.items.map((i: any) => [i.name, i]));
  assert.equal(byName["clip (1).mp4"].refs, 1);
  const info = await json(env, cookie, "GET", `/api/drive/node/${vid.uid}`);
  assert.deepEqual(info.data.notes.map((n: any) => n.id), [note.id]);

  // deleting a referenced file is refused unless forced (in the API and over WebDAV)
  let del = await json(env, cookie, "POST", "/api/drive/delete", { path: vid.path });
  assert.equal(del.status, 423);
  assert.equal(del.data.error, "referenced_by_notes");
  const davPath = "/dav" + vid.path.split("/").map(encodeURIComponent).join("/");
  assert.equal((await req(env, davPath, { method: "DELETE", headers: { Authorization: basic() } })).status, 423);
  assert.equal((await json(env, cookie, "POST", "/api/drive/delete", { path: "/筆記附件" })).status, 423, "folder containing referenced files too");

  // renaming / moving keeps the link working
  assert.equal((await json(env, cookie, "POST", "/api/drive/move", { from: vid.path, to: "/電影.mp4" })).status, 200);
  assert.equal((await req(env, vid.url, { headers: { cookie } })).status, 200);
  // overwrite via WebDAV keeps the uid too
  assert.equal((await req(env, "/dav/" + encodeURIComponent("電影.mp4"), { method: "PUT", headers: { Authorization: basic() }, body: "new" })).status, 204);
  assert.equal(await (await req(env, vid.url, { headers: { cookie } })).text(), "new");

  // once the note stops using it, plain delete works
  await json(env, cookie, "PATCH", `/api/notes/${note.id}`, { content: "nothing", base_version: saved.data.note.version });
  del = await json(env, cookie, "POST", "/api/drive/delete", { path: "/電影.mp4" });
  assert.equal(del.status, 200);
  // forced delete is possible
  assert.equal((await json(env, cookie, "POST", "/api/drive/delete", { path: img.path, force: true })).status, 200);
});

test("attach-init validates the note and the size cap", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  assert.equal((await json(env, cookie, "POST", "/api/drive/attach-init", { note_id: "nope", name: "a", size: 1 })).status, 404);
  const note = (await json(env, cookie, "POST", "/api/notes", { title: "t" })).data.note;
  assert.equal((await json(env, cookie, "POST", "/api/drive/attach-init", { note_id: note.id, name: "a", size: 60 * 1024 * 1024 })).status, 413);
});

test("public shares render attachments through /s/<slug>/f/ only for files the note references", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  const note = (await json(env, cookie, "POST", "/api/notes", { title: "分享", content: "" })).data.note;
  const img = await attach(env, cookie, note.id, "a.png", new Uint8Array([1, 2, 3]), "image/png");
  const song = await attach(env, cookie, note.id, "b.mp3", new Uint8Array([4, 5]), "audio/mpeg");
  const other = await attach(env, cookie, note.id, "secret.txt", new TextEncoder().encode("secret"), "text/plain");
  await json(env, cookie, "PATCH", `/api/notes/${note.id}`, { content: `![a](${img.url})\n\n![b](${song.url})`, base_version: note.version });
  const share = (await json(env, cookie, "POST", "/api/shares", { note_id: note.id })).data.share;

  const page = await req(env, `/s/${share.slug}`, { headers: { Accept: "text/html" } });
  const html = await page.text();
  assert.ok(html.includes(`<img src="/s/${share.slug}/f/${img.uid}/a.png"`), html);
  assert.ok(html.includes(`<audio controls preload="metadata" src="/s/${share.slug}/f/${song.uid}/b.mp3">`));
  let r = await req(env, `/s/${share.slug}/f/${img.uid}/a.png`);
  assert.equal(r.status, 200);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.equal((await req(env, `/s/${share.slug}/f/${other.uid}/secret.txt`)).status, 404, "unreferenced drive files never leak");

  // passphrase shares: files load only after the passphrase was entered (cookie)
  const locked = (await json(env, cookie, "POST", "/api/shares", { note_id: note.id, passphrase: "芝麻開門" })).data.share;
  assert.equal((await req(env, `/s/${locked.slug}/f/${img.uid}/a.png`)).status, 401);
  const v = await req(env, `/s/${locked.slug}/verify`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", Accept: "text/html" },
    body: "passphrase=" + encodeURIComponent("芝麻開門"),
  });
  assert.equal(v.status, 200);
  const proof = (v.headers.get("set-cookie") ?? "").split(";")[0];
  r = await req(env, `/s/${locked.slug}/f/${img.uid}/a.png`, { headers: { cookie: proof } });
  assert.equal(r.status, 200);
});

test("helpers: link rewriting and media detection", () => {
  assert.equal(rewriteDriveLinks("![x](/api/drive/file/abc/x.png)", "s1"), "![x](/s/s1/f/abc/x.png)");
  assert.equal(mediaKind("/api/drive/file/u/a%20b.MP4"), "video");
  assert.equal(mediaKind("/x/y.m4a?x=1"), "audio");
  assert.equal(mediaKind("/x/y.webp"), "image");
  assert.equal(mediaKind("/x/y.pdf"), "other");
});
