-- One row per commit, keyed by hash. The same commit seen in several clones
-- or after a repo moved keeps every place it was seen in commit_location;
-- commit.repo/project name one of them, a repo on disk when there is one.

CREATE TABLE commit_location (
  commit_id text NOT NULL REFERENCES commit ON DELETE CASCADE,
  repo      text NOT NULL,
  project   text,
  branch    text,
  PRIMARY KEY (commit_id, repo)
);
CREATE INDEX commit_location_repo ON commit_location (repo);

CREATE TEMP TABLE commit_rekey ON COMMIT DROP AS
  SELECT id AS old_id, hash AS new_id FROM commit WHERE id <> hash;

INSERT INTO commit (id, hash, message, author, branch, repo, project, committed_at)
  SELECT DISTINCT ON (hash) hash, hash, message, author, branch, repo, project, committed_at
  FROM commit WHERE id <> hash
  ORDER BY hash, repo
ON CONFLICT (id) DO NOTHING;

INSERT INTO commit_location (commit_id, repo, project, branch)
  SELECT k.new_id, coalesce(c.repo, ''), c.project, c.branch
  FROM commit c JOIN commit_rekey k ON k.old_id = c.id
ON CONFLICT DO NOTHING;

INSERT INTO changed (commit_id, file_id)
  SELECT k.new_id, ch.file_id FROM changed ch JOIN commit_rekey k ON k.old_id = ch.commit_id
ON CONFLICT DO NOTHING;

INSERT INTO about (src_table, src_id, project_id)
  SELECT 'commit', k.new_id, a.project_id FROM about a JOIN commit_rekey k ON a.src_table = 'commit' AND k.old_id = a.src_id
ON CONFLICT DO NOTHING;
DELETE FROM about a USING commit_rekey k WHERE a.src_table = 'commit' AND a.src_id = k.old_id;

INSERT INTO evidence (pattern_id, dst_table, dst_id)
  SELECT e.pattern_id, 'commit', k.new_id FROM evidence e JOIN commit_rekey k ON e.dst_table = 'commit' AND k.old_id = e.dst_id
ON CONFLICT DO NOTHING;
DELETE FROM evidence e USING commit_rekey k WHERE e.dst_table = 'commit' AND e.dst_id = k.old_id;

DELETE FROM commit c USING commit_rekey k WHERE c.id = k.old_id;
