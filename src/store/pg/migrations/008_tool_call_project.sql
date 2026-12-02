-- Copy the session's project onto tool calls, as prompt does, so a project
-- filter can run inside the BM25 index scan.

ALTER TABLE tool_call ADD COLUMN project text;
UPDATE tool_call t SET project = s.project FROM session s WHERE s.id = t.session_id;
CREATE INDEX tool_call_project ON tool_call (project);
