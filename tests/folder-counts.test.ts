import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEnv, login, json } from "./helpers/app.ts";

test("GET /api/folders: note_count per folder, all/unfiled counts, trash excluded", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  // a new account starts with welcome notes; count relative to that
  const base = (await json(env, cookie, "GET", "/api/folders")).data.counts;
  assert.equal(base.all, base.unfiled);
  const a = (await json(env, cookie, "POST", "/api/folders", { name: "工作" })).data.folder;
  const b = (await json(env, cookie, "POST", "/api/folders", { name: "空的" })).data.folder;
  const n1 = (await json(env, cookie, "POST", "/api/notes", { title: "1", folder_id: a.id })).data.note;
  await json(env, cookie, "POST", "/api/notes", { title: "2", folder_id: a.id });
  await json(env, cookie, "POST", "/api/notes", { title: "3" });

  const count = async () => (await json(env, cookie, "GET", "/api/folders")).data;
  let r = await count();
  const byId = (id: string) => r.folders.find((f: { id: string }) => f.id === id).note_count;
  assert.equal(byId(a.id), 2);
  assert.equal(byId(b.id), 0);
  assert.deepEqual(r.counts, { all: base.all + 3, unfiled: base.unfiled + 1 });

  // trashed notes are not counted
  assert.equal((await json(env, cookie, "DELETE", `/api/notes/${n1.id}`)).status, 200);
  r = await count();
  assert.equal(byId(a.id), 1);
  assert.deepEqual(r.counts, { all: base.all + 2, unfiled: base.unfiled + 1 });

  // deleting a folder moves its notes to 未分類
  await json(env, cookie, "DELETE", `/api/folders/${a.id}`);
  r = await count();
  assert.deepEqual(r.counts, { all: base.all + 2, unfiled: base.unfiled + 2 });
});
