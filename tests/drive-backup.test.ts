import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { makeEnv, login, json, app } from "./helpers/app.ts";
import { runScheduledBackups } from "../worker/backups.ts";
import { cronToSchedules, CRON_DAILY } from "../worker/backup-config.ts";
import * as store from "../worker/drive/store.ts";
import { DRIVE_BACKUP_DIR, backupFileName, pruneDriveBackups } from "../worker/drive-backup.ts";

test("built-in drive backup exists by default (no config) and 'back up now' writes /筆記備份/", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  const cfgs = (await json(env, cookie, "GET", "/api/backups/configs")).data.configs;
  const drive = cfgs.find((c: any) => c.type === "drive");
  assert.ok(drive, "drive backup config is created automatically");
  assert.equal(drive.enabled, 1);
  assert.equal(drive.schedule, "daily");
  assert.equal((await json(env, cookie, "DELETE", `/api/backups/configs/${drive.id}`)).status, 400, "built-in cannot be deleted");

  await json(env, cookie, "POST", "/api/notes", { title: "備份我", content: "重要內容" });
  const r = await json(env, cookie, "POST", "/api/backups/run-drive");
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.path.startsWith(DRIVE_BACKUP_DIR + "/inkvault-backup-"));
  const { bytes } = await store.readFile(env.DRIVE_DB as unknown as D1Database, r.data.path);
  const payload = JSON.parse(gunzipSync(bytes).toString("utf8"));
  assert.ok(payload.notes.some((n: any) => n.title === "備份我" && n.content === "重要內容"));
  const hist = (await json(env, cookie, "GET", "/api/backups/history")).data.history;
  assert.equal(hist[0].status, "completed");
  assert.equal(hist[0].config_name, drive.name);
});

test("cron: daily trigger backs up every account without any setup, keeps the newest N", async () => {
  const env = makeEnv(); // DRIVE_BACKUP_KEEP = 3
  await login(env);
  // simulate an account whose config row is missing (e.g. created before this feature)
  (env.DB as any).sql.exec("DELETE FROM backup_configs");
  assert.deepEqual(cronToSchedules(CRON_DAILY), ["daily"]);
  for (let i = 0; i < 5; i++) {
    await runScheduledBackups(env as any, ["daily"]);
    // distinct names: the real run uses timestamp + backup id; wait a tick between runs
    await new Promise((r) => setTimeout(r, 5));
  }
  const files = (await store.listChildren(env.DRIVE_DB as unknown as D1Database, DRIVE_BACKUP_DIR)).filter((n) => !n.is_folder);
  assert.equal(files.length, 3, files.map((f) => f.name).join(","));

  // disabled → scheduled run skips it, manual run still works
  const id = (env.DB as any).sql.prepare("SELECT id FROM backup_configs WHERE type='drive'").get().id;
  const cookie = await login(env);
  assert.equal((await json(env, cookie, "PATCH", `/api/backups/configs/${id}`, { enabled: false })).data.config.enabled, 0);
  await runScheduledBackups(env as any, ["daily"]);
  const n = (env.DB as any).sql.prepare("SELECT COUNT(*) AS n FROM backup_history").get().n;
  assert.equal(n, 5);
  assert.equal((await json(env, cookie, "POST", "/api/backups/run-drive")).status, 200);
});

test("backup names sort chronologically and pruning leaves other files alone", async () => {
  const a = backupFileName(Date.UTC(2026, 0, 2, 3, 4, 5), "abcdef0123");
  assert.equal(a, "inkvault-backup-2026-01-02-030405-abcdef01.json.gz");
  const env = makeEnv();
  const d = env.DRIVE_DB as unknown as D1Database;
  await store.mkdirp(d, DRIVE_BACKUP_DIR);
  for (const day of [1, 2, 3, 4]) await store.writeFile(d, `${DRIVE_BACKUP_DIR}/${backupFileName(Date.UTC(2026, 0, day), "x".repeat(8))}`, new Uint8Array([day]));
  await store.writeFile(d, `${DRIVE_BACKUP_DIR}/我的筆記.txt`, new Uint8Array([9]));
  assert.equal(await pruneDriveBackups(d, 2), 2);
  const names = (await store.listChildren(d, DRIVE_BACKUP_DIR)).map((n) => n.name).sort();
  assert.deepEqual(names, ["inkvault-backup-2026-01-03-000000-xxxxxxxx.json.gz", "inkvault-backup-2026-01-04-000000-xxxxxxxx.json.gz", "我的筆記.txt"]);
  void app;
});
