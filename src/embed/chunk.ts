import type { DocumentChunk } from "../store/index.ts";

/**
 * Split markdown into chunks of at most `max` characters (about 512 tokens at the
 * default), one heading section at a time, packing whole paragraphs. A chunk
 * repeats the last `overlap` characters of the previous one in its section so a
 * sentence cut at the boundary is still whole somewhere.
 */
export function chunkMarkdown(text: string, max = 1800, overlap = 200): DocumentChunk[] {
  const out: DocumentChunk[] = [];
  const headings: string[] = [];
  let lines: string[] = [];
  let fenced = false;

  const flush = () => {
    const body = lines.join("\n").trim();
    lines = [];
    if (!body) return;
    const heading = headings.filter(Boolean).join(" > ") || undefined;
    for (const t of pack(body, max, overlap)) out.push({ heading, text: t });
  };

  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const h = fenced ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h) {
      lines.push(line);
      continue;
    }
    flush();
    const level = h[1]!.length;
    headings.length = level - 1;
    headings[level - 1] = h[2]!;
  }
  flush();
  return out;
}

function pack(body: string, max: number, overlap: number): string[] {
  const out: string[] = [];
  let cur = "";
  const emit = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = cur.length > overlap ? cur.slice(-overlap) : "";
  };
  for (const para of body.split(/\n\s*\n/)) {
    for (const piece of split(para.trim(), max - overlap - 2)) {
      if (cur && cur.length + piece.length + 2 > max) emit();
      cur = cur ? `${cur}\n\n${piece}` : piece;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** A paragraph longer than `size` in consecutive windows; the carried tail supplies the overlap. */
function split(para: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < para.length; i += size) out.push(para.slice(i, i + size));
  return out;
}
