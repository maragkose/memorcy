/** Pattern identity: body + optional `@scope` suffix. Scope is appended after truncation. */

export const GLOBAL_SCOPE = "*";
const BODY_MAX = 90;

/** Stable key: truncated body, then `@scope` for project-scoped patterns. */
export function scopedKey(body: string, scope: string): string {
  const b = body.slice(0, BODY_MAX);
  return !scope || scope === GLOBAL_SCOPE ? b : `${b}@${scope}`;
}

/** Split on the last `@`. Global keys have no suffix. */
export function splitKey(key: string): { body: string; scope: string } {
  const i = key.lastIndexOf("@");
  if (i < 1) return { body: key, scope: GLOBAL_SCOPE };
  return { body: key.slice(0, i), scope: key.slice(i + 1) };
}

export type Bind = "hint" | "default" | "strong";

export function bindFromScore(score: number): Bind {
  if (score < 0.5) return "hint";
  if (score >= 0.8) return "strong";
  return "default";
}
