/** Open the store. One shared instance per process. */
import type { Config } from "../core/config.ts";
import { openPgStore } from "./pg/index.ts";
import type { Store } from "./types.ts";

export type * from "./types.ts";
export { EMBED_TABLES, SEARCH_TABLES, VECTOR_TABLES } from "./types.ts";

let singleton: Promise<Store> | undefined;

export function openStore(cfg: Config): Promise<Store> {
  return openPgStore(cfg);
}

export function getStore(cfg: Config): Promise<Store> {
  if (!singleton) {
    singleton = openStore(cfg);
    singleton.catch(() => { singleton = undefined; });
  }
  return singleton;
}

export async function closeStore(): Promise<void> {
  const s = singleton;
  singleton = undefined;
  if (s) await (await s).close();
}
