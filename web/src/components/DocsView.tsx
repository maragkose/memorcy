import { useEffect, useMemo, useState } from "react";
import { api, type DocCorpus, type DocSort, type DocumentFolder, type DocumentListItem } from "../api.ts";

interface Props {
  project?: string;
  corpus: DocCorpus;
  onCorpus: (c: DocCorpus) => void;
  onOpen: (path: string) => void;
}

/** Last directory and filename, e.g. "acme-sdlc | CHANGELOG.md". */
function pathLabel(p: string): string {
  const parts = p.split("/").filter(Boolean);
  if (parts.length === 0) return p;
  const file = parts[parts.length - 1];
  if (parts.length === 1) return file;
  return `${parts[parts.length - 2]} | ${file}`;
}

function breadcrumbs(prefix: string, roots: string[]): Array<{ label: string; path: string }> {
  const out: Array<{ label: string; path: string }> = [{ label: "All", path: "" }];
  if (!prefix) return out;
  const root = [...roots]
    .filter((r) => prefix === r || prefix.startsWith(`${r}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (root) {
    const name = root.split("/").filter(Boolean).pop() || root;
    out.push({ label: name, path: root });
  }
  const rest = root ? prefix.slice(root.length) : prefix;
  let acc = root ?? "";
  for (const seg of rest.split("/").filter(Boolean)) {
    acc = `${acc}/${seg}`;
    out.push({ label: seg, path: acc });
  }
  return out;
}

export default function DocsView({ project, corpus, onCorpus, onOpen }: Props) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [prefix, setPrefix] = useState("");
  const [sort, setSort] = useState<DocSort>("mtime");
  const [ext, setExt] = useState("");
  const [roots, setRoots] = useState<string[]>([]);
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<DocumentListItem[]>([]);
  const [folders, setFolders] = useState<DocumentFolder[]>([]);
  const [exts, setExts] = useState<Array<{ ext: string; n: number }>>([]);
  const [total, setTotal] = useState(0);
  const [limit, setLimit] = useState(60);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 220);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    let cancelled = false;
    setRoots([]);
    api.config().then((c) => {
      if (cancelled) return;
      setRoots(corpus === "note" ? c.notes.roots : c.files.roots);
    }).catch(() => {
      if (!cancelled) setRoots([]);
    });
    return () => {
      cancelled = true;
    };
  }, [corpus]);

  const rootsKey = roots.join("|");
  useEffect(() => {
    if (!rootsKey) return;
    const list = rootsKey.split("|");
    setPrefix(list.length === 1 ? list[0] : "");
    setExt("");
    setOffset(0);
    setQ("");
  }, [corpus, rootsKey]);

  useEffect(() => {
    setOffset(0);
  }, [prefix, project, debounced, sort, ext]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .documents({
        corpus,
        q: debounced || undefined,
        project,
        prefix: prefix || undefined,
        ext: ext || undefined,
        sort,
        limit: 60,
        offset,
      })
      .then((r) => {
        if (cancelled) return;
        setItems(r.items);
        setFolders(r.folders);
        setExts(r.exts);
        setTotal(r.total);
        setLimit(r.limit);
      })
      .catch(() => {
        if (cancelled) return;
        setItems([]);
        setFolders([]);
        setExts([]);
        setTotal(0);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [corpus, project, debounced, prefix, sort, ext, offset]);

  const crumbs = useMemo(() => breadcrumbs(prefix, roots), [prefix, roots]);
  const searching = Boolean(debounced);
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + limit, total);

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mx-auto max-w-4xl">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-slate-100">Documents</h2>
          <span className="text-xs text-slate-500">
            {loading ? "loading…" : searching ? `${from}–${to} of ${total}` : `${folders.length} folders · ${from}–${to} of ${total} files`}
          </span>
          <div className="ml-auto flex rounded-lg border border-slate-800 bg-slate-900 p-0.5">
            <button
              onClick={() => onCorpus("note")}
              className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                corpus === "note" ? "bg-sky-500/20 text-sky-300" : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Notes
            </button>
            <button
              onClick={() => onCorpus("file")}
              className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                corpus === "file" ? "bg-sky-500/20 text-sky-300" : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Files
            </button>
          </div>
        </div>

        <p className="mb-3 text-xs text-slate-500">
          {corpus === "note"
            ? "Deliberate notes vault. Open a folder, or search by path."
            : "Home-wide files. Drill into a folder, or search by path."}
        </p>

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={corpus === "note" ? "Search notes by path…" : "Search files by path…"}
            className="min-w-[12rem] flex-1 rounded-lg border border-slate-700/70 bg-slate-900/70 px-3 py-1.5 text-sm text-slate-200 placeholder-slate-500 outline-none focus:border-sky-500"
          />
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value === "name" ? "name" : "mtime")}
            className="rounded-lg border border-slate-700/70 bg-slate-900/70 px-2 py-1.5 text-xs text-slate-300 outline-none focus:border-sky-500"
          >
            <option value="mtime">Recent</option>
            <option value="name">Name</option>
          </select>
        </div>

        {exts.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-1">
            <button
              onClick={() => setExt("")}
              className={`rounded-md px-2 py-0.5 text-[11px] ${
                !ext ? "bg-sky-500/20 text-sky-300" : "text-slate-400 hover:text-slate-200"
              }`}
            >
              all types
            </button>
            {exts.map((e) => (
              <button
                key={e.ext}
                onClick={() => setExt(e.ext === ext ? "" : e.ext)}
                className={`rounded-md px-2 py-0.5 font-mono text-[11px] ${
                  ext === e.ext ? "bg-sky-500/20 text-sky-300" : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {e.ext} {e.n}
              </button>
            ))}
          </div>
        )}

        {!searching && (
          <nav className="mb-3 flex flex-wrap items-center gap-1 text-xs text-slate-400">
            {crumbs.map((c, i) => (
              <span key={`${c.path}-${i}`} className="flex items-center gap-1">
                {i > 0 && <span className="text-slate-600">/</span>}
                <button
                  onClick={() => setPrefix(c.path)}
                  className={c.path === prefix ? "text-slate-100" : "hover:text-sky-300"}
                >
                  {c.label}
                </button>
              </span>
            ))}
          </nav>
        )}

        {!searching && folders.length > 0 && (
          <ul className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {folders.map((f) => (
              <li key={f.path}>
                <button
                  onClick={() => setPrefix(f.path)}
                  className="w-full rounded-xl border border-slate-800 bg-slate-900/40 px-3 py-2 text-left hover:border-sky-500/40 hover:bg-slate-900"
                >
                  <div className="truncate text-sm font-medium text-slate-100">{f.name}/</div>
                  <div className="text-[11px] text-slate-500">{f.n} files</div>
                </button>
              </li>
            ))}
          </ul>
        )}

        {loading && items.length === 0 && folders.length === 0 ? (
          <p className="text-slate-500">loading…</p>
        ) : items.length === 0 ? (
          <p className="text-slate-500">
            {searching
              ? "No matching files."
              : folders.length > 0
                ? "No files in this folder. Open a subfolder above."
                : corpus === "note"
                  ? "No notes indexed yet. Put markdown in ~/Notes, or add another vault in Settings."
                  : "No files indexed yet. The daemon walks the files roots on its slow timer."}
          </p>
        ) : (
          <ul className="space-y-2">
            {items.map((d) => (
              <li key={d.path}>
                <button
                  onClick={() => onOpen(d.path)}
                  className="w-full rounded-xl border border-slate-800 bg-slate-900/40 p-3 text-left hover:border-sky-500/40 hover:bg-slate-900"
                >
                  <div className="truncate text-sm font-medium text-slate-100">
                    {d.pinned ? "★ " : ""}
                    {pathLabel(d.path)}
                  </div>
                  <div className="mt-0.5 break-all font-mono text-[11px] text-slate-500">{d.path}</div>
                </button>
              </li>
            ))}
          </ul>
        )}

        {total > limit && (
          <div className="mt-4 flex items-center justify-between text-xs text-slate-400">
            <button
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - limit))}
              className="rounded-md border border-slate-800 px-3 py-1 disabled:opacity-30"
            >
              Previous
            </button>
            <span>
              page {Math.floor(offset / limit) + 1} of {Math.ceil(total / limit)}
            </span>
            <button
              disabled={offset + limit >= total}
              onClick={() => setOffset(offset + limit)}
              className="rounded-md border border-slate-800 px-3 py-1 disabled:opacity-30"
            >
              Next
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
