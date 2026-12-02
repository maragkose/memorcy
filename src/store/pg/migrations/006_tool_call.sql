-- Tool calls with their (scrubbed, capped) results; `ref` points at the
-- original in the session archive.

CREATE TABLE tool_call (
  id            text PRIMARY KEY,               -- '<session key>::<call id>'
  session_id    text NOT NULL REFERENCES session ON DELETE CASCADE,
  seq           integer NOT NULL,
  ts            timestamptz,
  tool          text NOT NULL,
  name          text NOT NULL,
  args          jsonb,
  args_text     text NOT NULL DEFAULT '',
  result        text NOT NULL DEFAULT '',
  result_bytes  integer NOT NULL DEFAULT 0,
  is_error      boolean NOT NULL DEFAULT false,
  ref           jsonb
);

CREATE INDEX tool_call_session ON tool_call (session_id, seq);
CREATE INDEX tool_call_tool ON tool_call (tool);
CREATE INDEX tool_call_bm25 ON tool_call USING bm25 ((fts_prep(args_text || ' ' || result))) WITH (text_config = 'public.memorcy_text');
