/**
 * Adapter registry: resolves session adapters by id. Add new tools here and to
 * `SESSION_ADAPTERS` in config.
 */
import type { Config } from "../core/config.ts";
import type { SourceAdapter } from "./types.ts";
import { CursorAdapter } from "./cursor.ts";
import { ClaudeAdapter } from "./claude.ts";
import { GrokAdapter } from "./grok.ts";
import { CopilotAdapter } from "./copilot.ts";
import { VscodeCopilotAdapter } from "./vscode-copilot.ts";

const FACTORIES: Record<string, (cfg: Config) => SourceAdapter> = {
  cursor: (cfg) => new CursorAdapter(cfg),
  copilot: (cfg) => new CopilotAdapter(cfg),
  "vscode-copilot": (cfg) => new VscodeCopilotAdapter(cfg),
  claude: (cfg) => new ClaudeAdapter(cfg),
  grok: (cfg) => new GrokAdapter(cfg),
};

/** Adapters enabled by `MEM_INGEST_SOURCES`. Disabled ones are never constructed. */
export function buildAdapters(cfg: Config): Map<string, SourceAdapter> {
  return new Map(cfg.ingest.sources.map((id) => [id, FACTORIES[id]!(cfg)]));
}

/** Any adapter by id, enabled or not: explicit commands such as `backfill --tool` run it once. */
export function getAdapter(cfg: Config, id: string): SourceAdapter | undefined {
  return FACTORIES[id]?.(cfg);
}

/** Whether an adapter finds sessions yet; none today. */
export const STUB_ADAPTERS = new Set<string>();
