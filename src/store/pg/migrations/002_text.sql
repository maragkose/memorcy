-- No stemming, lowercase plus accent folding: the same contract as SurrealDB's cm_text analyzer.
CREATE TEXT SEARCH CONFIGURATION memorcy_text (COPY = pg_catalog.simple);
ALTER TEXT SEARCH CONFIGURATION memorcy_text
  ALTER MAPPING FOR asciiword, asciihword, hword_asciipart, word, hword, hword_part
  WITH unaccent, simple;

-- Split camelCase ('canonicalRepo' -> 'canonical Repo', 'HTTPServer' -> 'HTTP Server')
-- and turn punctuation into spaces. Letter/digit runs stay whole: splitting 'e2e' or
-- 'bm25' yields near-universal one-character tokens that swamp the ranking.
-- Must stay IMMUTABLE: BM25 expression indexes call it.
CREATE FUNCTION fts_prep(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT regexp_replace(
    regexp_replace(
      regexp_replace(coalesce(t, ''), '([[:lower:]])([[:upper:]])', '\1 \2', 'g'),
      '([[:upper:]])([[:upper:]][[:lower:]])', '\1 \2', 'g'),
    '[^[:alnum:]]+', ' ', 'g');
$$;

-- Opaque keys for rows that have no natural id, shaped like SurrealDB's (20 chars, [0-9a-z]).
CREATE FUNCTION gen_id() RETURNS text
LANGUAGE sql VOLATILE
AS $$
  SELECT string_agg(substr('0123456789abcdefghijklmnopqrstuvwxyz', 1 + floor(random() * 36)::int, 1), '')
  FROM generate_series(1, 20);
$$;
