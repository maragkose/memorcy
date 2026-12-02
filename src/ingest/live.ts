/**
 * Live coordination: the database is the job bus.
 *
 * Flow:
 *   1. ingestion writes the session ('ingesting'), then marks it 'raw'
 *   2. the store notifies this subscriber
 *   3. it claims the session ('enriching'), enriches it, and sets 'ready'
 *
 * Sessions left raw while no subscriber was listening are picked up by sweep(),
 * at start and on every ingest tick. The claim keeps a notification and a sweep
 * from enriching the same session twice.
 */
import type { Config } from "../core/config.ts";
import type { EnrichmentProvider } from "../enrichment/types.ts";
import type { SessionForSummary } from "../core/types.ts";
import type { SessionKey, Store } from "../store/index.ts";
import { enrichSession } from "../enrichment/run.ts";
import { failureLines } from "./tools.ts";
import { log } from "../core/log.ts";

export interface EnrichmentSubscriber {
  stop(): Promise<void>;
  /** Enrich every session still raw. Overlapping calls share one pass. */
  sweep(): Promise<void>;
}

export async function startEnrichmentSubscriber(
  store: Store,
  cfg: Config,
  provider: EnrichmentProvider,
): Promise<EnrichmentSubscriber> {
  const enrichOne = (key: SessionKey) => enrichRaw(store, provider, key, cfg.patterns.tools);
  const stop = await store.jobs.onRawSession((key) => void enrichOne(key));
  log.info(`enrichment subscriber running (provider=${provider.id})`);
  let pass: Promise<void> | undefined;
  const sweep = () => {
    pass ??= (async () => {
      const pending = await store.sessions.rawKeys().catch((e) => {
        log.warn("raw session sweep failed", e);
        return [];
      });
      if (pending.length) log.info(`enriching ${pending.length} session(s) left raw`);
      for (const key of pending) await enrichOne(key);
    })().finally(() => { pass = undefined; });
    return pass;
  };
  void sweep();
  return { stop, sweep };
}

async function enrichRaw(store: Store, provider: EnrichmentProvider, key: SessionKey, failures: boolean): Promise<void> {
  try {
    if (!(await store.sessions.claimRaw(key))) return;
    const c = await store.sessions.content(key);
    const input: SessionForSummary = {
      sessionId: c?.externalId ?? key,
      title: c?.title,
      project: c?.project,
      prompts: (c?.prompts ?? []).map((p) => ({
        actor: (p.role as SessionForSummary["prompts"][number]["actor"]) ?? "user",
        text: p.text ?? "",
      })),
      files: c?.files ?? [],
      commands: c?.commands ?? [],
      ...(failures ? { failures: failureLines(await store.toolCalls.list(key)) } : {}),
    };
    await enrichSession(store, provider, key, input);
    log.debug(`enriched ${key}`);
  } catch (err) {
    log.error(`enrichment failed for ${key}`, err);
    await store.sessions.setStatus(key, "error").catch(() => {});
  }
}
