/** Distinct lowercase alphanumeric terms longer than one character; the cap keeps match refs sane. */
export function queryTerms(query: string, max = 6): string[] {
  const seen = new Set<string>();
  for (const t of query.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (t.length > 1) seen.add(t);
    if (seen.size >= max) break;
  }
  return [...seen];
}
