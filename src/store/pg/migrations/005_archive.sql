-- Catalog of the raw session archive. The archive directory is the source of
-- truth; `memorcy archive reindex` rebuilds these tables from its manifests.

CREATE TABLE archive_snapshot (
  id          text PRIMARY KEY,
  taken_at    timestamptz NOT NULL,
  sources     text[] NOT NULL,
  files       integer NOT NULL,
  bytes_raw   bigint NOT NULL,
  bytes_new   bigint NOT NULL,
  new_chunks  integer NOT NULL,
  seconds     real NOT NULL,
  errors      integer NOT NULL
);

-- One row per file ever archived, with its latest version.
CREATE TABLE archive_file (
  source         text NOT NULL,
  path           text NOT NULL,
  size           bigint NOT NULL,
  mtime          timestamptz NOT NULL,
  hash           text NOT NULL,
  session_key    text,
  first_seen     timestamptz NOT NULL,
  last_seen      timestamptz NOT NULL,
  last_snapshot  text NOT NULL,
  deleted_at     timestamptz,
  versions       integer NOT NULL DEFAULT 1,
  PRIMARY KEY (source, path)
);

CREATE INDEX archive_file_session ON archive_file (session_key) WHERE session_key IS NOT NULL;
CREATE INDEX archive_file_deleted ON archive_file (deleted_at) WHERE deleted_at IS NOT NULL;
