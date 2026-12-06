-- inkvault-db (binding DB): notes, folders, tags, search, sharing, backups, logins, MCP, AI
-- One file holds the whole schema for this database (merged from the earlier
-- per-feature migrations before the first deploy). Every statement is idempotent (IF NOT EXISTS), so it is safe to apply to a
-- database that already ran the old per-feature files: only missing pieces get created.

-- ===== init =====
-- Inkvault schema v1 (M0)
-- Timestamps are Unix epoch milliseconds (INTEGER). Ids are TEXT (crypto.randomUUID()).

-- The sole admin account is created lazily on first successful login
-- (credentials come from ADMIN_USERNAME / ADMIN_PASSWORD env).
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);

-- Session tokens are stored hashed (SHA-256); raw token only lives in the cookie.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Multi-level folders with fractional sort_order for drag-drop reordering (M1).
CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_folders_account ON folders(account_id, parent_id, sort_order);

-- Notes: soft-delete (trash) + purge deadline; `version` drives optimistic concurrency.
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  favorite INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  purge_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_account ON notes(account_id, deleted_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_folder ON notes(account_id, folder_id);

-- Version history snapshots (written on content-changing updates; retention policy in M2).
CREATE TABLE IF NOT EXISTS note_versions (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'edit',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_note_versions_note ON note_versions(note_id, version DESC);

-- Tags (extraction from note bodies arrives in M1/M2).
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, name)
);

CREATE TABLE IF NOT EXISTS note_tags (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (note_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag_id);

-- Per-account key/value settings (locale, theme, accent, ...).
CREATE TABLE IF NOT EXISTS settings (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, key)
);

-- ===== search =====
-- M2: full-text search via FTS5 + version history retention + recents
-- FTS5 virtual table for notes (content + title).
-- D1 supports FTS5; we use the `unicode61` tokenizer with `remove_diacritics=2`
-- which handles CJK reasonably (character-by-character, no stemming).
-- For better CJK segmentation, a future migration can switch to `trigram`.

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  title, content,
  content=notes,
  content_rowid=rowid,
  tokenize='unicode61 remove_diacritics 2'
);

-- Triggers to keep FTS in sync with the notes table.
CREATE TRIGGER IF NOT EXISTS notes_fts_insert AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

CREATE TRIGGER IF NOT EXISTS notes_fts_delete AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
END;

CREATE TRIGGER IF NOT EXISTS notes_fts_update AFTER UPDATE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
  INSERT INTO notes_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

-- Backfill FTS for existing notes.
-- Rebuild the index from notes (idempotent, so re-running this file is safe).
INSERT INTO notes_fts(notes_fts) VALUES ('rebuild');

-- Version history retention: keep up to 50 snapshots per note.
-- Older snapshots are purged by the daily cron (see worker/cron.ts).
CREATE TABLE IF NOT EXISTS note_version_retention (
  note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  max_versions INTEGER NOT NULL DEFAULT 50
);

-- Recents: track last-viewed notes per account (top 20).
CREATE TABLE IF NOT EXISTS recents (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  viewed_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, note_id)
);
CREATE INDEX IF NOT EXISTS idx_recents_account ON recents(account_id, viewed_at DESC);

-- ===== wiki =====
-- M4: wiki links, backlinks, block references, embeds
-- Track wiki links between notes for backlinks and graph view.

CREATE TABLE IF NOT EXISTS wiki_links (
  id TEXT PRIMARY KEY,
  source_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target_note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
  target_title TEXT NOT NULL,
  link_type TEXT NOT NULL DEFAULT 'wiki', -- 'wiki', 'block', 'embed'
  block_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wiki_links_source ON wiki_links(source_note_id);
CREATE INDEX IF NOT EXISTS idx_wiki_links_target ON wiki_links(target_note_id);
CREATE INDEX IF NOT EXISTS idx_wiki_links_title ON wiki_links(target_title);

-- Block-level content for block references and embeds.
CREATE TABLE IF NOT EXISTS note_blocks (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  block_id TEXT NOT NULL, -- ^block-id from markdown
  block_type TEXT NOT NULL, -- 'paragraph', 'heading', 'list', 'code', 'quote', 'callout', 'math', 'mermaid'
  content TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(note_id, block_id)
);
CREATE INDEX IF NOT EXISTS idx_note_blocks_note ON note_blocks(note_id);
CREATE INDEX IF NOT EXISTS idx_note_blocks_block_id ON note_blocks(block_id);

-- ===== mcp =====
-- M5: API keys, OAuth 2.1 + PKCE, MCP endpoints
-- API keys for programmatic access (ink_... prefix).

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  permissions TEXT NOT NULL DEFAULT 'read', -- JSON array: ["read","write","delete","trash"]
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER, -- NULL = never expires
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_account ON api_keys(account_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

-- OAuth 2.1 clients (third-party applications).
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_secret_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(account_id, name)
);

-- OAuth authorization codes (short-lived, single-use).
CREATE TABLE IF NOT EXISTS oauth_codes (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  code_challenge TEXT NOT NULL, -- PKCE S256 challenge
  scope TEXT NOT NULL DEFAULT 'read',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL -- 10 minutes
);
CREATE INDEX IF NOT EXISTS idx_oauth_codes_hash ON oauth_codes(code_hash);

-- OAuth access tokens (long-lived, refreshable).
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  access_token_hash TEXT NOT NULL UNIQUE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'read',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, -- 24 hours
  refresh_expires_at INTEGER NOT NULL -- 30 days
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_access ON oauth_tokens(access_token_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_refresh ON oauth_tokens(refresh_token_hash);

-- OAuth grants (audit log of authorized clients).
CREATE TABLE IF NOT EXISTS oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE(client_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_account ON oauth_grants(account_id);

-- MCP request log (audit trail for API access).
CREATE TABLE IF NOT EXISTS mcp_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  oauth_token_id TEXT REFERENCES oauth_tokens(id) ON DELETE SET NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_requests_account ON mcp_requests(account_id, created_at DESC);

-- ===== ai =====
-- M6: AI embeddings for semantic search
-- Stores per-note embedding vectors in D1 (JSON text).
-- Cosine similarity computed in Worker JS (brute-force, fine for <1000 notes).

CREATE TABLE IF NOT EXISTS note_embeddings (
  note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  vector TEXT NOT NULL, -- JSON array of numbers
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ===== sharing =====
-- M7: public sharing & export
-- Public share links with optional passphrase and expiry.

CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE, -- public URL slug
  passphrase_hash TEXT, -- NULL = no passphrase
  expires_at INTEGER, -- NULL = never expires
  view_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(account_id, note_id)
);
CREATE INDEX IF NOT EXISTS idx_shares_slug ON shares(slug);
CREATE INDEX IF NOT EXISTS idx_shares_account ON shares(account_id);

-- Export jobs (async ZIP generation for large notes).
CREATE TABLE IF NOT EXISTS export_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending', 'processing', 'completed', 'failed'
  format TEXT NOT NULL, -- 'json', 'zip', 'markdown'
  note_ids TEXT, -- JSON array of note IDs, NULL = all
  kv_key TEXT, -- KV key for the exported file
  error TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_export_jobs_account ON export_jobs(account_id, created_at DESC);

-- ===== backups =====
-- M8: off-site backups
-- Backup configurations and history.

CREATE TABLE IF NOT EXISTS backup_configs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL, -- 'webdav' or 's3'
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  schedule TEXT, -- cron expression, NULL = manual only
  encryption_key_hash TEXT NOT NULL, -- encrypted by CredentialVault
  config_json TEXT NOT NULL, -- encrypted by CredentialVault
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(account_id, name)
);
CREATE INDEX IF NOT EXISTS idx_backup_configs_account ON backup_configs(account_id);

CREATE TABLE IF NOT EXISTS backup_history (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  config_id TEXT NOT NULL REFERENCES backup_configs(id) ON DELETE CASCADE,
  status TEXT NOT NULL, -- 'pending', 'running', 'completed', 'failed'
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  bytes_uploaded INTEGER NOT NULL DEFAULT 0,
  notes_backed_up INTEGER NOT NULL DEFAULT 0,
  files_backed_up INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_backup_history_account ON backup_history(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_history_config ON backup_history(config_id);

-- ===== login_attempts =====
-- Failed-login log used for per-IP rate limiting (cleaned up by the cron job).
CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts(ip, attempted_at);
