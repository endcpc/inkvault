import { now } from "./util";
import { pruneOrphanRefs } from "./drive/refs";

/**
 * Daily housekeeping (cron trigger `17 3 * * *` in wrangler.jsonc):
 *  - drop expired sessions
 *  - mark backup runs stuck in 'running' for over an hour as failed
 *  - hard-delete trashed notes past their 30-day purge deadline
 *  - purge version snapshots beyond retention limit (default 50 per note)
 *  - drive: prune note references of purged notes, drop abandoned staged uploads
 */
export async function runCleanup(env: Env): Promise<void> {
  const ts = now();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?1`).bind(ts),
    // A run that died mid-flight (Worker evicted) would otherwise show "running" forever and block retries.
    env.DB.prepare(`UPDATE backup_history SET status = 'failed', completed_at = ?1, error = 'interrupted' WHERE status = 'running' AND started_at < ?2`).bind(ts, ts - 60 * 60 * 1000),
    env.DB.prepare(`DELETE FROM login_attempts WHERE attempted_at < ?1`).bind(ts - 24 * 60 * 60 * 1000),
    env.DB.prepare(`DELETE FROM notes WHERE purge_at IS NOT NULL AND purge_at < ?1`).bind(ts),
    // Keep only the N most-recent snapshots per note (N = retention.max_versions, default 50).
    // Uses ROW_NUMBER() rank (distance from newest), NOT the raw version number.
    env.DB.prepare(`
      DELETE FROM note_versions
       WHERE id IN (
         SELECT id FROM (
           SELECT nv.id,
                  ROW_NUMBER() OVER (PARTITION BY nv.note_id ORDER BY nv.version DESC) AS rn,
                  COALESCE((SELECT r.max_versions FROM note_version_retention r WHERE r.note_id = nv.note_id), 50) AS maxv
             FROM note_versions nv
         )
         WHERE rn > maxv
       )
    `),
  ]);
  // Drive: forget references held by notes that no longer exist, and drop abandoned staged uploads.
  if (env.DRIVE_DB) {
    try {
      await pruneOrphanRefs(env.DB, env.DRIVE_DB);
      const cutoff = ts - 6 * 60 * 60 * 1000;
      await env.DRIVE_DB.batch([
        env.DRIVE_DB.prepare(`DELETE FROM chunks WHERE node_id IN (SELECT id FROM nodes WHERE stage_target IS NOT NULL AND updated_at < ?1)`).bind(cutoff),
        env.DRIVE_DB.prepare(`DELETE FROM nodes WHERE stage_target IS NOT NULL AND updated_at < ?1`).bind(cutoff),
      ]);
    } catch (err) {
      console.error("[cron] drive housekeeping failed", err);
    }
  }
}
