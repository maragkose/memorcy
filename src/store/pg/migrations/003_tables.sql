-- Primary keys equal the SurrealDB record keys, so ids in links, pins, and claims survive migration.

CREATE TABLE project (
  id   text PRIMARY KEY DEFAULT gen_id(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  path text
);

CREATE TABLE file (
  id       text PRIMARY KEY DEFAULT gen_id(),
  path     text NOT NULL UNIQUE,
  language text
);

-- Shared across sessions: one row per distinct command text.
CREATE TABLE command (
  id   text PRIMARY KEY DEFAULT gen_id(),
  text text NOT NULL UNIQUE
);

-- id = '<tool>::<external_id>'
CREATE TABLE session (
  id           text PRIMARY KEY,
  tool         text NOT NULL,
  external_id  text NOT NULL,
  project      text,
  title        text,
  summary      text,
  status       text NOT NULL DEFAULT 'raw',
  started_at   timestamptz,
  ended_at     timestamptz,
  source_mtime timestamptz,
  pinned       boolean NOT NULL DEFAULT false,
  tags         text[],
  UNIQUE (tool, external_id)
);
CREATE INDEX session_project ON session (project);
CREATE INDEX session_started ON session (started_at DESC);
CREATE INDEX session_raw ON session (id) WHERE status = 'raw';

-- The `contains` edge is session_id. `project` copies the session's, so a project
-- filter can run inside the BM25 index scan.
CREATE TABLE prompt (
  id         text PRIMARY KEY DEFAULT gen_id(),
  session_id text NOT NULL REFERENCES session ON DELETE CASCADE,
  project    text,
  role       text NOT NULL,
  text       text NOT NULL,
  ts         timestamptz,
  seq        bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX prompt_session ON prompt (session_id, seq);
CREATE INDEX prompt_project ON prompt (project);

-- The `decided` edge is (source_table, source_id): a session or a document.
-- `project` is the owning session's, empty for documents (as on SurrealDB).
CREATE TABLE decision (
  id           text PRIMARY KEY DEFAULT gen_id(),
  source_table text NOT NULL,
  source_id    text NOT NULL,
  project      text,
  text         text NOT NULL,
  kind         text,
  confidence   double precision,
  seq          bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX decision_source ON decision (source_table, source_id, seq);
CREATE INDEX decision_project ON decision (project);

-- id = path
CREATE TABLE document (
  id           text PRIMARY KEY,
  path         text NOT NULL UNIQUE,
  title        text,
  content      text,
  project      text,
  ext          text,
  bytes        bigint,
  source_mtime timestamptz,
  pinned       boolean NOT NULL DEFAULT false,
  tags         text[],
  headings     text[],
  frontmatter  jsonb,
  corpus       text NOT NULL DEFAULT 'file'
);
CREATE INDEX document_project ON document (project);

-- id = '<repo>::<hash>'
CREATE TABLE commit (
  id           text PRIMARY KEY,
  hash         text NOT NULL,
  message      text NOT NULL,
  author       text,
  branch       text,
  repo         text,
  project      text,
  committed_at timestamptz
);
CREATE INDEX commit_repo ON commit (repo);
CREATE INDEX commit_project ON commit (project);

-- id = fingerprint
CREATE TABLE backlog_item (
  id             text PRIMARY KEY,
  fingerprint    text NOT NULL UNIQUE,
  text           text NOT NULL,
  kind           text NOT NULL,
  status         text NOT NULL DEFAULT 'open',
  project        text,
  topic          text NOT NULL,
  source_table   text NOT NULL,
  source_id      text NOT NULL,
  source_present boolean NOT NULL DEFAULT true,
  rel_path       text,
  doc_status     text,
  claimed_by     text,
  claimed_at     timestamptz,
  updated_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX backlog_status ON backlog_item (status);
CREATE INDEX backlog_topic ON backlog_item (topic);
CREATE INDEX backlog_source ON backlog_item (source_table, source_id);

CREATE TABLE pattern (
  id         text PRIMARY KEY DEFAULT gen_id(),
  key        text NOT NULL UNIQUE,
  kind       text NOT NULL,
  label      text NOT NULL,
  action     text,
  symbol     text,
  score      double precision,
  support    integer,
  scope      text NOT NULL DEFAULT '*',
  muted      boolean NOT NULL DEFAULT false,
  pinned     boolean NOT NULL DEFAULT false,
  first_seen timestamptz,
  last_seen  timestamptz,
  updated_at timestamptz
);

-- Human curation of patterns. Survives the pattern table being rebuilt.
CREATE TABLE pattern_pref (
  id         text PRIMARY KEY DEFAULT gen_id(),
  key        text NOT NULL UNIQUE,
  state      text NOT NULL,
  action     text,
  updated_at timestamptz
);

-- id = 'current' for the global roll-up, else the project scope.
CREATE TABLE profile (
  id         text PRIMARY KEY,
  data       jsonb,
  updated_at timestamptz
);

-- ---------- edges ----------
-- touched and ran keep one row per occurrence: pattern inference counts repeats.

CREATE TABLE touched (
  seq        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id text NOT NULL REFERENCES session ON DELETE CASCADE,
  file_id    text NOT NULL REFERENCES file ON DELETE CASCADE,
  op         text
);
CREATE INDEX touched_session ON touched (session_id);
CREATE INDEX touched_file ON touched (file_id);

CREATE TABLE ran (
  seq        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id text NOT NULL REFERENCES session ON DELETE CASCADE,
  command_id text NOT NULL REFERENCES command ON DELETE CASCADE
);
CREATE INDEX ran_session ON ran (session_id);

CREATE TABLE changed (
  commit_id text NOT NULL REFERENCES commit ON DELETE CASCADE,
  file_id   text NOT NULL REFERENCES file ON DELETE CASCADE,
  PRIMARY KEY (commit_id, file_id)
);
CREATE INDEX changed_file ON changed (file_id);

-- session, document, or commit -> project
CREATE TABLE about (
  src_table  text NOT NULL,
  src_id     text NOT NULL,
  project_id text NOT NULL REFERENCES project ON DELETE CASCADE,
  PRIMARY KEY (src_table, src_id, project_id)
);
CREATE INDEX about_project ON about (project_id);

CREATE TABLE mentions (
  document_id text NOT NULL REFERENCES document ON DELETE CASCADE,
  file_id     text NOT NULL REFERENCES file ON DELETE CASCADE,
  PRIMARY KEY (document_id, file_id)
);

CREATE TABLE links (
  src_id text NOT NULL REFERENCES document ON DELETE CASCADE,
  dst_id text NOT NULL REFERENCES document ON DELETE CASCADE,
  PRIMARY KEY (src_id, dst_id)
);

-- pattern -> session, commit, decision, or command
CREATE TABLE evidence (
  pattern_id text NOT NULL REFERENCES pattern ON DELETE CASCADE,
  dst_table  text NOT NULL,
  dst_id     text NOT NULL,
  PRIMARY KEY (pattern_id, dst_table, dst_id)
);
CREATE INDEX evidence_dst ON evidence (dst_table, dst_id);

-- Every edge in one shape, for the MCP graph_query tool.
CREATE VIEW edge_all (kind, src_table, src_id, dst_table, dst_id) AS
            SELECT 'about', src_table, src_id, 'project', project_id FROM about
  UNION ALL SELECT 'contains', 'session', session_id, 'prompt', id FROM prompt
  UNION ALL SELECT 'touched', 'session', session_id, 'file', file_id FROM touched
  UNION ALL SELECT 'decided', source_table, source_id, 'decision', id FROM decision
  UNION ALL SELECT 'changed', 'commit', commit_id, 'file', file_id FROM changed
  UNION ALL SELECT 'mentions', 'document', document_id, 'file', file_id FROM mentions
  UNION ALL SELECT 'links', 'document', src_id, 'document', dst_id FROM links
  UNION ALL SELECT 'evidence', 'pattern', pattern_id, dst_table, dst_id FROM evidence
  UNION ALL SELECT 'ran', 'session', session_id, 'command', command_id FROM ran;

-- One row per owner and model. HNSW indexes are partial, one per configured model,
-- created by the store at its dimension.
CREATE TABLE embedding (
  owner_table text NOT NULL,
  owner_id    text NOT NULL,
  model       text NOT NULL,
  dim         integer NOT NULL,
  vec         vector NOT NULL,
  PRIMARY KEY (owner_table, owner_id, model)
);

-- Wakes the enrichment worker. A sweep covers rows written while nobody listened.
CREATE FUNCTION notify_session_raw() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('memorcy_session_raw', NEW.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER session_raw_notify
  AFTER INSERT OR UPDATE OF status ON session
  FOR EACH ROW WHEN (NEW.status = 'raw')
  EXECUTE FUNCTION notify_session_raw();
