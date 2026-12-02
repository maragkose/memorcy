import type { Store } from "../store/index.ts";
import { splitKey } from "./keys.ts";

export type PrefState = "pin" | "mute" | "default";

export interface PatternPref {
  key: string;
  state: PrefState;
  action?: string;
}

/** Load curation rows. `default` / missing means the engine score stands. */
export async function loadPrefs(store: Store): Promise<Map<string, PatternPref>> {
  const rows = await store.patterns.prefs();
  const map = new Map<string, PatternPref>();
  for (const r of rows) {
    if (!r.key) continue;
    const state = r.state === "pin" || r.state === "mute" ? r.state : "default";
    if (state === "default") continue;
    map.set(r.key, { key: r.key, state, action: r.action });
  }
  return map;
}

/**
 * Full key wins, then the unsuffixed body (mute Markdown everywhere).
 */
export function resolvePref(key: string, prefs: Map<string, PatternPref>): PatternPref {
  const hit = prefs.get(key);
  if (hit) return hit;
  const { body } = splitKey(key);
  if (body !== key) {
    const parent = prefs.get(body);
    if (parent) return parent;
  }
  return { key, state: "default" };
}

/** Pin / mute / unpin a pattern. Unpin deletes the pref row. */
export async function setPatternPref(
  store: Store,
  key: string,
  state: PrefState,
  action?: string,
): Promise<void> {
  if (state === "default") {
    await store.patterns.deletePref(key);
    await applyPrefToLiveRows(store, key, "default");
    return;
  }
  await store.patterns.upsertPref(key, state, action === undefined ? undefined : action || null);
  await applyPrefToLiveRows(store, key, state);
}

/**
 * Copy a pref onto matching pattern rows so listing updates without waiting
 * for the next recompute. An unsuffixed key applies to every `@scope` variant.
 */
export async function applyPrefToLiveRows(store: Store, key: string, state: PrefState): Promise<void> {
  const unsuffixed = splitKey(key).body === key;
  await store.patterns.applyPref(key, { muted: state === "mute", pinned: state === "pin" }, unsuffixed);
}
