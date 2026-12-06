-- Public share links for single drive files (/d/<slug>). One link per file (re-sharing replaces
-- the slug, so an old link stops working). Keyed by the file's stable uid, so renaming or moving
-- the file keeps the link; deleting the file makes the link 404. Password and expiry are both
-- optional.
CREATE TABLE file_shares (
  id              TEXT    PRIMARY KEY,
  uid             TEXT    NOT NULL UNIQUE,
  slug            TEXT    NOT NULL UNIQUE,
  passphrase_hash TEXT,              -- optional password; NULL = anyone with the link
  expires_at      INTEGER,           -- NULL = never expires
  download_count  INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
