-- Inkvault — cloud drive schema (D1 binding DRIVE_DB, database "inkvault-drive").
-- Ported from d1-driver (github.com/heartnathan/d1-driver): file payloads are split into
-- 512 KiB BLOB rows in `chunks`, metadata lives in `nodes`.
--
-- Apply:  npx wrangler d1 migrations apply inkvault-drive --local   (or --remote)

CREATE TABLE nodes (
  -- AUTOINCREMENT: ids are never reused, so an upload id can never point at another file.
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Stable public id (24 hex chars). Survives rename / move / overwrite; used by notes
  -- (/api/drive/file/<uid>/<name>) so reorganising the drive never breaks a note.
  uid          TEXT    NOT NULL UNIQUE,
  path         TEXT    NOT NULL UNIQUE,
  parent_path  TEXT    NOT NULL,
  name         TEXT    NOT NULL,
  is_folder    INTEGER NOT NULL DEFAULT 0,
  size         INTEGER NOT NULL DEFAULT 0,
  mime         TEXT    NOT NULL DEFAULT 'application/octet-stream',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  -- Non-NULL while an upload is staged (hidden): the path the file will get on commit.
  stage_target TEXT
);
CREATE INDEX idx_nodes_parent ON nodes(parent_path, is_folder, name);

-- Fixed-size chunks: every chunk except the last one of a file is exactly 512 KiB and
-- seq runs 0..n-1, so a byte range maps straight onto a seq range (HTTP Range support).
CREATE TABLE chunks (
  node_id INTEGER NOT NULL,
  seq     INTEGER NOT NULL,
  data    BLOB    NOT NULL,
  PRIMARY KEY (node_id, seq)
);

-- Which notes embed / link which drive files (note ids live in the notes DB; no cross-DB FK).
-- Maintained on every note save; the drive UI shows the count and refuses silent deletes.
CREATE TABLE note_refs (
  uid        TEXT    NOT NULL,
  note_id    TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (uid, note_id)
);
CREATE INDEX idx_note_refs_note ON note_refs(note_id);
