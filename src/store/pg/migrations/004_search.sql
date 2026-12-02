-- BM25 over fts_prep(...). Queries must use the same expression to hit the index.
CREATE INDEX session_bm25 ON session USING bm25 ((fts_prep(summary))) WITH (text_config = 'public.memorcy_text');
CREATE INDEX prompt_bm25 ON prompt USING bm25 ((fts_prep(text))) WITH (text_config = 'public.memorcy_text');
CREATE INDEX document_title_bm25 ON document USING bm25 ((fts_prep(title))) WITH (text_config = 'public.memorcy_text');
CREATE INDEX document_content_bm25 ON document USING bm25 ((fts_prep(content))) WITH (text_config = 'public.memorcy_text');
CREATE INDEX decision_bm25 ON decision USING bm25 ((fts_prep(text))) WITH (text_config = 'public.memorcy_text');
CREATE INDEX commit_bm25 ON commit USING bm25 ((fts_prep(message))) WITH (text_config = 'public.memorcy_text');
CREATE INDEX command_bm25 ON command USING bm25 ((fts_prep(text))) WITH (text_config = 'public.memorcy_text');
