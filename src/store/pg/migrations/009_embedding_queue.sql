-- Embeddings become a job of their own: a row needs a vector when it has none for
-- the configured model or its text hash changed. Vectors are stored as halfvec,
-- which halves their size; the store recreates the HNSW index on the new type.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT indexname FROM pg_indexes
           WHERE schemaname = current_schema() AND tablename = 'embedding' AND indexname LIKE 'embedding_hnsw_%' LOOP
    EXECUTE format('DROP INDEX %I', r.indexname);
  END LOOP;
END $$;

ALTER TABLE embedding ALTER COLUMN vec TYPE halfvec USING vec::halfvec;
ALTER TABLE embedding ADD COLUMN text_hash text;
-- Identical texts (re-ingested prompts get new ids) reuse a vector instead of recomputing it.
CREATE INDEX embedding_text_hash ON embedding (model, text_hash);

-- Note documents are embedded in heading-aware chunks; file-index documents get one vector.
CREATE TABLE document_chunk (
  id          text PRIMARY KEY,
  document_id text NOT NULL REFERENCES document (id) ON DELETE CASCADE,
  ordinal     integer NOT NULL,
  heading     text,
  text        text NOT NULL
);
CREATE INDEX document_chunk_document ON document_chunk (document_id, ordinal);
-- The next notes sync treats these as changed and writes their chunks.
UPDATE document SET source_mtime = NULL WHERE corpus = 'note';
