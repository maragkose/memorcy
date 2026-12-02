/**
 * Note structure parser (Layer 1). Pure, deterministic functions that pull the
 * structure a human note author relies on — frontmatter, headings, tags,
 * wikilinks, checkbox tasks, and path-like mentions — out of markdown/plain text.
 *
 * No DB access here: this only reads text and returns candidates. Resolving
 * mentions/wikilinks to real graph nodes happens in the ingest layer.
 */

export interface ParsedNote {
  frontmatter: Record<string, unknown>;
  body: string; // content with frontmatter stripped
  tags: string[]; // from `#tag` and frontmatter `tags:`
  headings: string[]; // H1..H3 outline text
  wikilinks: string[]; // [[Target]] and relative markdown link targets
  mentions: string[]; // path-like tokens (candidates, resolved later)
  tasks: { open: string[]; done: string[] };
}

/** Split YAML frontmatter (--- ... ---) from the body; parse a shallow subset. */
export function splitFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
  const m = content.match(/^\uFEFF?---\n([\s\S]*?)\n---\n?/);
  if (!m) return { frontmatter: {}, body: content };
  const fm = parseSimpleYaml(m[1] ?? "");
  return { frontmatter: fm, body: content.slice(m[0].length) };
}

/**
 * Minimal YAML: `key: value` and `key: [a, b]` / block lists. Enough for the
 * common `tags:`, `title:`, `status:` frontmatter without a YAML dependency.
 */
function parseSimpleYaml(src: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = src.split("\n");
  let curKey: string | null = null;
  const block: string[] = [];
  const flush = () => {
    if (curKey && block.length) out[curKey] = block.slice();
    curKey = null;
    block.length = 0;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) continue;
    const listItem = line.match(/^\s*-\s+(.*)$/);
    if (listItem && curKey) {
      block.push(unquote(listItem[1]!));
      continue;
    }
    flush();
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!;
    const val = kv[2]!.trim();
    if (val === "") {
      curKey = key; // block list follows
    } else if (val.startsWith("[") && val.endsWith("]")) {
      out[key] = val.slice(1, -1).split(",").map((s) => unquote(s.trim())).filter(Boolean);
    } else {
      out[key] = unquote(val);
    }
  }
  flush();
  return out;
}

function unquote(s: string): string {
  return s.replace(/^['"]|['"]$/g, "").trim();
}

/** Blank out fenced/inline code so tags and links inside code aren't matched. */
function stripCode(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ");
}

/**
 * Blank out only fenced code blocks, keeping inline `code`. Used for mentions,
 * because file paths are very often written in inline code (`src/x/notes.ts`).
 */
function stripFenced(body: string): string {
  return body.replace(/```[\s\S]*?```/g, " ");
}

/** H1..H3 heading text, in document order. */
export function extractHeadings(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split("\n")) {
    const m = line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
    if (m) out.push(m[2]!.trim());
  }
  return dedupe(out).slice(0, 50);
}

/** `#tag` hashtags (not `#` headings) plus frontmatter tags. */
export function extractHashtags(body: string): string[] {
  const clean = stripCode(body).replace(/^#{1,6}\s.*$/gm, " "); // drop heading lines
  const out = new Set<string>();
  for (const m of clean.matchAll(/(?:^|\s)#([a-z0-9][a-z0-9_-]{1,40})/gi)) {
    out.add(m[1]!.toLowerCase());
  }
  return [...out];
}

/** `[[Wikilink]]` targets and relative markdown links to notes. */
export function extractWikilinks(body: string): string[] {
  const clean = stripCode(body);
  const out = new Set<string>();
  for (const m of clean.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
    out.add(m[1]!.trim());
  }
  for (const m of clean.matchAll(/\[[^\]]+\]\(([^)]+\.(?:md|markdown))\)/gi)) {
    const target = m[1]!.split("#")[0]!.trim();
    if (!target || /^https?:/i.test(target)) continue;
    // Resolve relative links (./ARCHITECTURE.md, ../doc/x.md) to their basename.
    const base = target.replace(/^\.*\//, "").split("/").pop();
    if (base) out.add(base);
  }
  return [...out].slice(0, 100);
}

/** Path-like tokens that likely name a real file (resolved against the graph later). */
export function extractMentions(body: string): string[] {
  const clean = stripFenced(body);
  const out = new Set<string>();
  // Tokens with a slash and a file-ish tail, or bare filenames with a code extension.
  for (const m of clean.matchAll(/(?:^|[\s(`"'])([\w./-]*\/[\w./-]*\.\w{1,6})/g)) {
    const t = m[1]!.replace(/[).,'"`]+$/, "");
    if (t.length >= 3 && !/^https?:/i.test(t)) out.add(t);
  }
  for (const m of clean.matchAll(/(?:^|[\s(`"'])([\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|hpp|sh|sql|md|json|yaml|yml|toml))\b/gi)) {
    out.add(m[1]!);
  }
  return [...out].slice(0, 200);
}

/** Markdown checkbox tasks: `- [ ]` open, `- [x]` done. */
export function extractTasks(body: string): { open: string[]; done: string[] } {
  const open: string[] = [];
  const done: string[] = [];
  for (const line of body.split("\n")) {
    const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/);
    if (!m) continue;
    const text = m[2]!.trim();
    if (text.length < 3 || text.length > 240) continue;
    (m[1] === " " ? open : done).push(text);
  }
  return { open: dedupe(open).slice(0, 50), done: dedupe(done).slice(0, 50) };
}

/** Prefer frontmatter `title`, else first H1, else undefined. */
export function titleFromParsed(fm: Record<string, unknown>, headings: string[]): string | undefined {
  const t = typeof fm.title === "string" ? fm.title.trim() : "";
  if (t && t.length <= 120) return t;
  const h = headings[0];
  return h && h.length <= 120 ? h : undefined;
}

/** Parse a note into its structural parts in one pass. */
export function parseNote(content: string): ParsedNote {
  const { frontmatter, body } = splitFrontmatter(content);
  const headings = extractHeadings(body);
  const fmTags = normalizeTagList(frontmatter.tags);
  const tags = dedupe([...fmTags, ...extractHashtags(body)]);
  return {
    frontmatter,
    body,
    tags,
    headings,
    wikilinks: extractWikilinks(body),
    mentions: extractMentions(body),
    tasks: extractTasks(body),
  };
}

function normalizeTagList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).toLowerCase().replace(/^#/, "").trim()).filter(Boolean);
  if (typeof v === "string") return v.split(/[,\s]+/).map((s) => s.toLowerCase().replace(/^#/, "").trim()).filter(Boolean);
  return [];
}

function dedupe<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}
