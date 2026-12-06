import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeD1, asD1 } from "./helpers/d1.ts";
import * as store from "../worker/drive/store.ts";
import { syncNoteRefs, extractDriveUids, pruneOrphanRefs } from "../worker/drive/refs.ts";

const fresh = () => asD1(new FakeD1(["drive-migrations"]));
const bytes = (n: number, seed = 1) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
};
async function drain(s: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(s).arrayBuffer());
}

test("path helpers normalise and reject reserved / invalid names", () => {
  assert.equal(store.normPath("a//b/"), "/a/b");
  assert.equal(store.parentOf("/a/b"), "/a");
  assert.equal(store.baseName("/a/b.txt"), "b.txt");
  assert.throws(() => store.assertChildPath("/"));
  assert.throws(() => store.assertChildPath("/.__stage__/x"));
  assert.throws(() => store.assertChildPath("/a/.."));
});

test("folders: create, mkdirp, duplicates and missing parents", async () => {
  const db = fresh();
  await store.createFolder(db, "/docs");
  await assert.rejects(store.createFolder(db, "/docs"), (e: store.StoreError) => e.status === 409);
  await assert.rejects(store.createFolder(db, "/nope/kid"), (e: store.StoreError) => e.status === 409);
  await store.mkdirp(db, "/a/b/c");
  assert.deepEqual(await store.listAllFolders(db), ["/", "/a", "/a/b", "/a/b/c", "/docs"]);
});

test("writeFile from a stream round-trips across many chunks, uses fixed 512 KiB chunks", async () => {
  const db = fresh();
  const data = bytes(store.CHUNK_SIZE * 2 + 1234);
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let o = 0; o < data.length; o += 70_000) c.enqueue(data.slice(o, o + 70_000)); // odd-sized pieces
      c.close();
    },
  });
  const { node, created } = await store.writeFile(db, "/big.bin", stream);
  assert.equal(created, true);
  assert.equal(node.size, data.length);
  const { bytes: back } = await store.readFile(db, "/big.bin");
  assert.deepEqual(back, data);
  // ranged read across a chunk boundary
  const part = await drain(store.readStream(db, node, store.CHUNK_SIZE - 10, store.CHUNK_SIZE + 9));
  assert.deepEqual(part, data.slice(store.CHUNK_SIZE - 10, store.CHUNK_SIZE + 10));
});

test("chunked upload: hidden until finished, out-of-order 4 MiB pieces, small pieces renumbered", async () => {
  const db = fresh();
  await store.createFolder(db, "/up");
  const data = bytes(store.PIECE_MAX + 1000, 7);
  const id = await store.initUpload(db, "/up/f.bin", undefined, data.length);
  assert.equal((await store.listChildren(db, "/up")).length, 0, "staged upload must not be listed");
  await store.putPiece(db, id, 1, data.slice(store.PIECE_MAX));
  await store.putPiece(db, id, 0, data.slice(0, store.PIECE_MAX));
  const node = await store.finishUpload(db, id, data.length);
  assert.equal(node.path, "/up/f.bin");
  assert.deepEqual((await store.readFile(db, "/up/f.bin")).bytes, data);

  // 512 KiB pieces (seq 0,1,2 → chunk seqs 0,8,16) are renumbered so ranges still work
  const d2 = bytes(store.CHUNK_SIZE * 2 + 5, 9);
  const id2 = await store.initUpload(db, "/up/g.bin", undefined, d2.length);
  for (let s = 0; s * store.CHUNK_SIZE < d2.length; s++) await store.putPiece(db, id2, s, d2.slice(s * store.CHUNK_SIZE, (s + 1) * store.CHUNK_SIZE));
  const n2 = await store.finishUpload(db, id2, d2.length);
  assert.deepEqual(await drain(store.readStream(db, n2, store.CHUNK_SIZE * 2, store.CHUNK_SIZE * 2 + 4)), d2.slice(store.CHUNK_SIZE * 2));

  const id3 = await store.initUpload(db, "/up/h.bin", undefined, 10);
  await store.putPiece(db, id3, 0, bytes(5));
  await assert.rejects(store.finishUpload(db, id3, 10), (e: store.StoreError) => e.code === "size_mismatch");
  await assert.rejects(store.initUpload(db, "/up/huge", undefined, 51 * 1024 * 1024), (e: store.StoreError) => e.status === 413);
});

test("overwrite keeps the uid (note links survive) and replaces content atomically", async () => {
  const db = fresh();
  const a = (await store.writeFile(db, "/x.txt", new TextEncoder().encode("one"))).node;
  const b = await store.writeFile(db, "/x.txt", new TextEncoder().encode("two!"));
  assert.equal(b.created, false);
  assert.equal(b.node.uid, a.uid);
  const byUid = await store.getNodeByUid(db, a.uid);
  assert.equal(byUid?.size, 4);
  assert.equal(new TextDecoder().decode((await store.readFile(db, "/x.txt")).bytes), "two!");
});

test("move keeps uid, copy gets new uids, recursive delete", async () => {
  const db = fresh();
  await store.mkdirp(db, "/p/q");
  const f = (await store.writeFile(db, "/p/q/a.txt", new TextEncoder().encode("hi"))).node;
  await store.moveNode(db, "/p", "/r");
  assert.equal((await store.getNodeByUid(db, f.uid))?.path, "/r/q/a.txt");
  await store.copyNode(db, "/r", "/s");
  const copy = await store.getNode(db, "/s/q/a.txt");
  assert.ok(copy && copy.uid !== f.uid);
  assert.equal(new TextDecoder().decode((await store.readFile(db, "/s/q/a.txt")).bytes), "hi");
  await assert.rejects(store.moveNode(db, "/r", "/r/q/inside"), (e: store.StoreError) => e.status === 400);
  assert.equal(await store.deleteNode(db, "/s"), 3);
  assert.equal(await store.getNode(db, "/s/q/a.txt"), null);
  const u = await store.getUsage(db);
  assert.deepEqual(u, { files: 1, bytes: 2, folders: 2 });
});

test("note references: extraction, delete protection, force, orphan pruning", async () => {
  const db = fresh();
  const f = (await store.writeFile(db, "/img.png", bytes(10))).node;
  const content = `hello ![pic](/api/drive/file/${f.uid}/img.png) and [x](/api/drive/file/${f.uid})`;
  assert.deepEqual(extractDriveUids(content), [f.uid]);
  await syncNoteRefs(db, "note-1", content);
  const listed = (await store.listChildren(db, "/")).find((n) => n.uid === f.uid);
  assert.equal(listed?.refs, 1);
  await assert.rejects(store.deleteNode(db, "/img.png"), (e: store.StoreError) => e.status === 423 && e.code === "referenced_by_notes");
  await store.moveNode(db, "/img.png", "/renamed.png"); // rename is always fine
  await syncNoteRefs(db, "note-1", "no more links");
  await store.deleteNode(db, "/renamed.png");

  const g = (await store.writeFile(db, "/g.png", bytes(10))).node;
  await syncNoteRefs(db, "gone-note", `/api/drive/file/${g.uid}`);
  const notesDb = asD1(new FakeD1(["migrations"]));
  assert.equal(await pruneOrphanRefs(notesDb, db), 1);
  await store.deleteNode(db, "/g.png"); // no longer referenced
});
