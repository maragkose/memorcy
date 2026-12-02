/**
 * Shared enrichment step: summarize a session, then mark it 'ready'. The
 * embedding job picks it up from there. Used by both the live subscriber and inline backfill so batch and
 * live paths behave identically.
 */
import type { EnrichmentProvider } from "./types.ts";
import type { SessionForSummary } from "../core/types.ts";
import type { SessionKey, Store } from "../store/index.ts";

export async function enrichSession(
  store: Store,
  provider: EnrichmentProvider,
  key: SessionKey,
  input: SessionForSummary,
): Promise<void> {
  const summaryObj = provider.summarize
    ? await provider.summarize(input)
    : { summary: "", decisions: [] };

  await store.sessions.setSummary(key, { summary: summaryObj.summary, title: summaryObj.title });

  // Decisions stay on the decision log. The backlog is document-backed and is
  // filled from notes/files, not from these chat sentences.
  for (const d of summaryObj.decisions ?? []) {
    await store.sessions.addDecision({ table: "session", id: key }, d);
  }
}
