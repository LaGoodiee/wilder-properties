-- Wider Properties: listings, admin users and settings.
CREATE TABLE IF NOT EXISTS properties (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  slug        TEXT UNIQUE,                       -- used in /property/<slug>
  status      TEXT    NOT NULL DEFAULT 'sale',   -- sale | rent | other
  badge       TEXT,
  hot         INTEGER NOT NULL DEFAULT 0,
  title       TEXT    NOT NULL,
  location    TEXT,
  price       TEXT,
  old_price   TEXT,
  price_note  TEXT,
  description TEXT,
  features    TEXT    NOT NULL DEFAULT '[]',     -- JSON array of strings
  duration    TEXT,
  note        TEXT,
  video_key   TEXT,                              -- R2 object key
  poster_key  TEXT,                              -- R2 object key
  photos      TEXT    NOT NULL DEFAULT '[]',     -- JSON array of R2 keys
  sort_order  INTEGER NOT NULL DEFAULT 1000,
  published   INTEGER NOT NULL DEFAULT 1,
  sanity_id   TEXT UNIQUE,                       -- set for listings imported from Sanity
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS properties_list ON properties (published, sort_order, created_at);

CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  email        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  pw_hash      TEXT    NOT NULL,                 -- pbkdf2$<iterations>$<salt b64>$<hash b64>
  must_change  INTEGER NOT NULL DEFAULT 1,       -- 1 = must set a new password at next sign-in
  failed       INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,       -- unix ms
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  last_login   TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
