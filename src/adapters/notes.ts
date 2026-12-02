/**
 * DocSource: walks configured roots for markdown/text/pdf (notes vaults or a
 * home-wide file index). Applies directory/secret/size filters. Notes vs files
 * differ only in which roots they walk and whether ingest infers structure.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { Config } from "../core/config.ts";
import type { DocRef } from "../core/types.ts";
import { log } from "../core/log.ts";

const SECRET_RE = /(^\.env)|(^\.?netrc)|(id_rsa)|(id_ed25519)|(\.pem$)|(\.key$)|(\.pfx$)|(\.p12$)|(\.crt$)|(credential)|(secret)|(\.kdbx$)|(tok\.txt$)|(\.tok\.txt$)/i;

export interface FileWalkOpts {
  roots: string[];
  exts: string[];
  ignoreDirs: string[];
  maxBytes: number;
  /** Skip these trees (note vaults, when walking $HOME as files). */
  skipRoots?: string[];
}

/** True if `file` is `root` or a path inside it. */
export function pathIsUnder(file: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function notesWalkOpts(cfg: Config): FileWalkOpts {
  return {
    roots: cfg.notes.roots,
    exts: cfg.notes.exts,
    ignoreDirs: cfg.notes.ignoreDirs,
    maxBytes: cfg.notes.maxBytes,
  };
}

export function filesWalkOpts(cfg: Config): FileWalkOpts {
  return {
    roots: cfg.files.roots,
    exts: cfg.files.exts,
    ignoreDirs: cfg.files.ignoreDirs,
    maxBytes: cfg.files.maxBytes,
    skipRoots: cfg.notes.enabled ? cfg.notes.roots : [],
  };
}

export class NotesSource {
  readonly id: string;
  private roots: string[];
  private exts: Set<string>;
  private ignore: Set<string>;
  private maxBytes: number;
  private skipRoots: string[];

  constructor(cfgOrOpts: Config | FileWalkOpts, kind: "notes" | "files" = "notes") {
    const opts: FileWalkOpts = isWalkOpts(cfgOrOpts)
      ? cfgOrOpts
      : kind === "files"
        ? filesWalkOpts(cfgOrOpts)
        : notesWalkOpts(cfgOrOpts);
    this.id = kind;
    this.roots = opts.roots;
    this.exts = new Set(opts.exts);
    this.ignore = new Set(opts.ignoreDirs);
    this.maxBytes = opts.maxBytes;
    this.skipRoots = (opts.skipRoots ?? []).map((r) => path.resolve(r));
  }

  async *discover(): AsyncIterable<DocRef> {
    for (const root of this.roots) {
      let ok = false;
      try {
        ok = (await fsp.stat(root)).isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) continue;
      if (this.skipRoots.some((s) => pathIsUnder(root, s))) continue;
      yield* this.walk(root);
    }
  }

  private async *walk(dir: string): AsyncIterable<DocRef> {
    if (this.skipRoots.some((s) => pathIsUnder(dir, s))) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = ent.name;
      const full = path.join(dir, name);
      if (ent.isDirectory()) {
        if (name.startsWith(".") || this.ignore.has(name)) continue;
        if (this.skipRoots.some((s) => pathIsUnder(full, s))) continue;
        yield* this.walk(full);
      } else if (ent.isFile()) {
        if (name.startsWith(".") || SECRET_RE.test(name)) continue;
        const ext = path.extname(name).toLowerCase();
        if (!this.exts.has(ext)) continue;
        let stat: import("node:fs").Stats;
        try {
          stat = await fsp.stat(full);
        } catch {
          continue;
        }
        if (stat.size > this.maxBytes) continue;
        yield {
          path: full,
          title: path.basename(name, ext),
          ext,
          bytes: stat.size,
          mtime: stat.mtime.toISOString(),
        };
      }
    }
  }

  async read(ref: DocRef): Promise<string> {
    if (ref.ext === ".pdf") return this.readPdf(ref.path);
    try {
      const text = await fsp.readFile(ref.path, "utf8");
      return normalize(text);
    } catch (e) {
      log.debug(`notes: failed to read ${ref.path}`, e);
      return "";
    }
  }

  private async readPdf(file: string): Promise<string> {
    try {
      const spec = "pdf-parse";
      const mod: any = await import(spec).catch(() => null);
      if (!mod) {
        log.debug("notes: pdf-parse not installed; skipping PDF content");
        return "";
      }
      const parse = mod.default ?? mod;
      const buf = await fsp.readFile(file);
      // A malformed PDF can make the parser hang as well as fail; give up on it after a minute.
      let timer: NodeJS.Timeout | undefined;
      const out = await Promise.race([
        parse(buf),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("pdf parse timed out")), 60_000); timer.unref?.(); }),
      ]).finally(() => clearTimeout(timer));
      return normalize(String(out?.text ?? ""));
    } catch (e) {
      log.debug(`notes: failed to parse pdf ${file}`, e);
      return "";
    }
  }
}

function isWalkOpts(v: Config | FileWalkOpts): v is FileWalkOpts {
  return Array.isArray((v as FileWalkOpts).roots) && Array.isArray((v as FileWalkOpts).exts);
}

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function titleFrom(ref: DocRef, content: string): string {
  const m = content.match(/^\s*#\s+(.+)$/m) ?? content.match(/^\s*(.+)\n=+\s*$/m);
  const h = m?.[1]?.trim();
  return h && h.length <= 120 ? h : (ref.title ?? path.basename(ref.path));
}
