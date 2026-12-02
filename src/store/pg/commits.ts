import { slugify } from "../../core/graph.ts";
import type { CommitStore } from "../types.ts";
import { relateProject, rows, type Db } from "./db.ts";

export function pgCommits(db: Db): CommitStore {
  return {
    async hashes(repo) {
      return new Set((await rows<{ commit_id: string }>(db, `SELECT commit_id FROM commit_location WHERE repo = $1`, [repo])).map((r) => r.commit_id));
    },

    async add(repo, c) {
      const id = c.hash;
      await db.query(
        `INSERT INTO commit (id, hash, message, repo, author, branch, project, committed_at)
         VALUES ($1, $1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           message = EXCLUDED.message,
           author = coalesce(commit.author, EXCLUDED.author),
           committed_at = coalesce(commit.committed_at, EXCLUDED.committed_at)`,
        [id, c.message, repo, c.author || null, c.branch || null, c.project || null, c.committedAt || null],
      );
      await db.query(
        `INSERT INTO commit_location (commit_id, repo, project, branch) VALUES ($1, $2, $3, $4)
         ON CONFLICT (commit_id, repo) DO UPDATE SET project = EXCLUDED.project, branch = coalesce(EXCLUDED.branch, commit_location.branch)`,
        [id, repo, c.project || null, c.branch || null],
      );
      // ON CONFLICT DO UPDATE may touch each row once per statement, so paths must be distinct.
      const paths = [...new Set(c.files)];
      if (paths.length > 0) {
        await db.query(
          `WITH f AS (
             INSERT INTO file (path) SELECT unnest($2::text[])
             ON CONFLICT (path) DO UPDATE SET path = EXCLUDED.path RETURNING id
           )
           INSERT INTO changed (commit_id, file_id) SELECT $1, id FROM f ON CONFLICT DO NOTHING`,
          [id, paths],
        );
      }
      if (c.project) await relateProject(db, "commit", id, slugify(c.project));
    },

    async settle(liveRepos) {
      const r = await db.query(
        `UPDATE commit c SET repo = l.repo, project = l.project, branch = coalesce(l.branch, c.branch)
         FROM (SELECT DISTINCT ON (commit_id) commit_id, repo, project, branch
               FROM commit_location WHERE repo = ANY($1) ORDER BY commit_id, repo) l
         WHERE l.commit_id = c.id AND (c.repo IS NULL OR NOT c.repo = ANY($1))`,
        [liveRepos],
      );
      return r.rowCount ?? 0;
    },
  };
}
