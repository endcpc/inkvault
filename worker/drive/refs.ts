/**
 * Note → drive file references. Notes embed drive files by stable uid
 * (`/api/drive/file/<uid>/<name>`), so renaming / moving files never breaks a note. This module keeps
 * DRIVE_DB.note_refs in sync so the drive can show "used by N notes" and refuse silent deletes.
 */

/** URL prefix every note uses for drive files. */
export const DRIVE_FILE_PREFIX = "/api/drive/file/";

const REF_RE = /\/api\/drive\/file\/([a-f0-9]{24})(?![a-f0-9])/g;

export function extractDriveUids(content: string): string[] {
  const out = new Set<string>();
  if (!content || !content.includes(DRIVE_FILE_PREFIX)) return [];
  for (const m of content.matchAll(REF_RE)) out.add(m[1]);
  return [...out];
}

/** Replace the reference set of one note (one D1 batch = one query). */
export async function syncNoteRefs(driveDb: D1Database | undefined, noteId: string, content: string, ts = Date.now()): Promise<void> {
  if (!driveDb) return;
  const uids = extractDriveUids(content).slice(0, 500);
  const stmts: D1PreparedStatement[] = [driveDb.prepare("DELETE FROM note_refs WHERE note_id = ?1").bind(noteId)];
  for (const uid of uids) {
    stmts.push(driveDb.prepare("INSERT OR IGNORE INTO note_refs (uid, note_id, created_at) VALUES (?1, ?2, ?3)").bind(uid, noteId, ts));
  }
  await driveDb.batch(stmts);
}

export async function removeNoteRefs(driveDb: D1Database | undefined, noteIds: string[]): Promise<void> {
  if (!driveDb || !noteIds.length) return;
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < noteIds.length; i += 80) {
    const slice = noteIds.slice(i, i + 80);
    stmts.push(driveDb.prepare(`DELETE FROM note_refs WHERE note_id IN (${slice.map((_, j) => `?${j + 1}`).join(",")})`).bind(...slice));
  }
  await driveDb.batch(stmts);
}

export async function notesReferencing(driveDb: D1Database, uid: string): Promise<string[]> {
  const { results } = await driveDb.prepare("SELECT note_id FROM note_refs WHERE uid = ?1 LIMIT 200").bind(uid).all<{ note_id: string }>();
  return (results ?? []).map((r) => r.note_id);
}

/**
 * Cron housekeeping: drop references held by notes that no longer exist (purged from trash,
 * deleted by an older client, …). Cheap: two queries per 80 distinct note ids.
 */
export async function pruneOrphanRefs(db: D1Database, driveDb: D1Database | undefined): Promise<number> {
  if (!driveDb) return 0;
  const { results } = await driveDb.prepare("SELECT DISTINCT note_id FROM note_refs LIMIT 2000").all<{ note_id: string }>();
  const ids = (results ?? []).map((r) => r.note_id);
  const gone: string[] = [];
  for (let i = 0; i < ids.length; i += 80) {
    const slice = ids.slice(i, i + 80);
    const { results: found } = await db
      .prepare(`SELECT id FROM notes WHERE id IN (${slice.map((_, j) => `?${j + 1}`).join(",")})`)
      .bind(...slice)
      .all<{ id: string }>();
    const have = new Set((found ?? []).map((r) => r.id));
    for (const id of slice) if (!have.has(id)) gone.push(id);
  }
  await removeNoteRefs(driveDb, gone);
  return gone.length;
}
