PRAGMA application_id = 1262636622;

CREATE TABLE attachments (
  hash TEXT PRIMARY KEY CHECK (length(hash) = 64 AND hash NOT GLOB '*[^a-f0-9]*'),
  size INTEGER NOT NULL CHECK (size > 0),
  created_at INTEGER NOT NULL,
  unused_since INTEGER,
  delete_after INTEGER,
  urgent INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1)),
  published_references INTEGER NOT NULL DEFAULT 0 CHECK (published_references >= 0),
  cleanup_failures INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_failures >= 0)
) STRICT;

CREATE INDEX attachment_cleanup ON attachments(delete_after, hash) WHERE delete_after IS NOT NULL;
CREATE INDEX attachment_cleanup_urgent ON attachments(delete_after, hash) WHERE urgent = 1;
CREATE INDEX attachment_unpublished ON attachments(size, hash) WHERE published_references = 0;

CREATE TABLE attachment_names (
  name TEXT PRIMARY KEY,
  hash TEXT NOT NULL REFERENCES attachments(hash) ON DELETE CASCADE
) STRICT;

CREATE INDEX attachment_name_hash ON attachment_names(hash);

CREATE TABLE staged_images (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL REFERENCES attachments(hash) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  node_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  prune_after INTEGER NOT NULL,
  flag_ids TEXT NOT NULL CHECK (json_valid(flag_ids))
) STRICT;

CREATE INDEX staged_image_hash ON staged_images(hash);
CREATE INDEX staged_image_expiration ON staged_images(prune_after, id);

CREATE TABLE entries (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  parent TEXT NOT NULL,
  name TEXT NOT NULL,
  directory INTEGER NOT NULL CHECK (directory IN (0, 1)),
  contents BLOB,
  attachment TEXT REFERENCES attachments(hash),
  revision TEXT NOT NULL,
  modified_at INTEGER NOT NULL,
  UNIQUE (parent, name),
  CHECK ((directory = 1 AND contents IS NULL AND attachment IS NULL)
    OR (directory = 0 AND (contents IS NULL) <> (attachment IS NULL)))
) STRICT;

CREATE INDEX entry_attachment ON entries(attachment) WHERE attachment IS NOT NULL;
CREATE INDEX entry_attachment_name ON entries(name, attachment) WHERE attachment IS NOT NULL;

CREATE TABLE versions (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('question', 'solution')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  flag_ids TEXT,
  content TEXT NOT NULL,
  content_length INTEGER NOT NULL,
  preview TEXT NOT NULL
) STRICT;

CREATE INDEX version_path_history ON versions(path, kind, sequence DESC);

CREATE TABLE submissions (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  actor TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'superseded', 'withdrawn')),
  updated_at TEXT NOT NULL,
  revision TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details)),
  markdown TEXT,
  html TEXT
) STRICT;

CREATE UNIQUE INDEX submission_active_path ON submissions(path) WHERE status = 'pending';
CREATE INDEX submission_path_history ON submissions(path, updated_at DESC, id DESC);
CREATE INDEX submission_actor_history ON submissions(actor, updated_at DESC, id DESC);
CREATE INDEX submission_status_history ON submissions(status, updated_at DESC, id DESC);

CREATE TABLE attachment_references (
  owner TEXT NOT NULL,
  hash TEXT NOT NULL REFERENCES attachments(hash),
  published INTEGER NOT NULL CHECK (published IN (0, 1)),
  PRIMARY KEY (owner, hash)
) WITHOUT ROWID, STRICT;

CREATE INDEX attachment_references_hash ON attachment_references(hash);

CREATE TRIGGER attachment_reference_added AFTER INSERT ON attachment_references WHEN NEW.published = 1
BEGIN
  UPDATE attachments SET published_references = published_references + 1 WHERE hash = NEW.hash;
END;

CREATE TRIGGER attachment_reference_removed AFTER DELETE ON attachment_references WHEN OLD.published = 1
BEGIN
  UPDATE attachments SET published_references = published_references - 1 WHERE hash = OLD.hash;
END;

CREATE TABLE staged_image_references (
  owner TEXT NOT NULL,
  image TEXT NOT NULL REFERENCES staged_images(id) ON DELETE CASCADE,
  PRIMARY KEY (owner, image)
) WITHOUT ROWID, STRICT;

CREATE INDEX staged_image_reference_image ON staged_image_references(image);

CREATE TABLE metadata (
  name TEXT PRIMARY KEY,
  value BLOB NOT NULL
) WITHOUT ROWID, STRICT;

CREATE TABLE receipts (
  id TEXT PRIMARY KEY,
  completed_at INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload))
) WITHOUT ROWID, STRICT;

CREATE INDEX receipt_expiry ON receipts(completed_at);

CREATE TABLE audit_events (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  occurred_at INTEGER NOT NULL,
  action TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (length(payload) <= 4096 AND json_valid(payload))
) STRICT;

CREATE INDEX audit_events_time ON audit_events(occurred_at DESC, sequence DESC);
CREATE INDEX audit_events_action ON audit_events(action);

PRAGMA user_version = 2;
