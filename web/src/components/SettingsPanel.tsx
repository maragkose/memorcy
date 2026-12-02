import { useEffect, useState } from "react";
import { api, type ArchiveStatus, type EmbeddingStatus, type IngestSettings, type PruneSessionsResult } from "../api.ts";

interface Props {
  open: boolean;
  onClose: () => void;
}

const SESSION_SOURCES: Array<{ id: string; label: string }> = [
  { id: "cursor", label: "Cursor" },
  { id: "copilot", label: "GitHub Copilot CLI" },
  { id: "vscode-copilot", label: "VS Code Copilot Chat" },
  { id: "claude", label: "Claude Code" },
  { id: "grok", label: "Grok CLI" },
];

function rootsText(roots: string[]): string {
  return roots.join("\n");
}

function parseRoots(text: string): string[] {
  return text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
}

function parseExts(text: string): string[] {
  return text.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

export default function SettingsPanel({ open, onClose }: Props) {
  const [form, setForm] = useState<IngestSettings | null>(null);
  const [notesRoots, setNotesRoots] = useState("");
  const [filesRoots, setFilesRoots] = useState("");
  const [notesExts, setNotesExts] = useState("");
  const [filesExts, setFilesExts] = useState("");
  const [intervalMin, setIntervalMin] = useState("20");
  const [syncMin, setSyncMin] = useState("60");
  const [digestMin, setDigestMin] = useState("60");
  const [skipPrefixes, setSkipPrefixes] = useState("");
  const [backlogSkip, setBacklogSkip] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pruned, setPruned] = useState<PruneSessionsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [archive, setArchive] = useState<ArchiveStatus | null>(null);
  const [embeddings, setEmbeddings] = useState<EmbeddingStatus | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSaved(false);
    setPruned(null);
    api.archive().then(setArchive).catch(() => setArchive(null));
    api.embeddings().then(setEmbeddings).catch(() => setEmbeddings(null));
    api
      .config()
      .then((c) => {
        setForm(c);
        setNotesRoots(rootsText(c.notes.roots));
        setFilesRoots(rootsText(c.files.roots));
        setNotesExts(c.notes.exts.join(", "));
        setFilesExts(c.files.exts.join(", "));
        setIntervalMin(String(Math.max(1, Math.round(c.files.intervalMs / 60_000))));
        if (c.sessions) setSyncMin(String(Math.max(1, Math.round(c.sessions.intervalMs / 60_000))));
        if (c.digest) setDigestMin(String(Math.max(1, Math.round(c.digest.intervalMs / 60_000))));
        setSkipPrefixes((c.cursor?.skipPrefixes ?? []).join("\n"));
        setBacklogSkip((c.backlog?.skip ?? []).join("\n"));
      })
      .catch((e) => setError(String(e)));
  }, [open]);

  if (!open) return null;

  const applyForm = (next: IngestSettings) => {
    setForm(next);
    setNotesRoots(rootsText(next.notes.roots));
    setFilesRoots(rootsText(next.files.roots));
    setNotesExts(next.notes.exts.join(", "));
    setFilesExts(next.files.exts.join(", "));
    setIntervalMin(String(Math.max(1, Math.round(next.files.intervalMs / 60_000))));
    if (next.sessions) setSyncMin(String(Math.max(1, Math.round(next.sessions.intervalMs / 60_000))));
    if (next.digest) setDigestMin(String(Math.max(1, Math.round(next.digest.intervalMs / 60_000))));
    setSkipPrefixes((next.cursor?.skipPrefixes ?? []).join("\n"));
    setBacklogSkip((next.backlog?.skip ?? []).join("\n"));
  };

  const payload = () => {
    if (!form) return null;
    return {
      notes: {
        ...form.notes,
        roots: parseRoots(notesRoots),
        exts: parseExts(notesExts),
      },
      files: {
        ...form.files,
        roots: parseRoots(filesRoots),
        exts: parseExts(filesExts),
        intervalMs: Math.max(1, Number(intervalMin) || 20) * 60_000,
      },
      cursor: { skipPrefixes: parseRoots(skipPrefixes) },
      backlog: { skip: parseRoots(backlogSkip) },
      ...(form.sessions
        ? { sessions: { ...form.sessions, intervalMs: Math.max(1, Number(syncMin) || 60) * 60_000 } }
        : {}),
      ...(form.digest ? { digest: { intervalMs: Math.max(1, Number(digestMin) || 60) * 60_000 } } : {}),
    };
  };

  const save = async () => {
    const body = payload();
    if (!body) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    setPruned(null);
    try {
      applyForm(await api.saveConfig(body));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const prune = async () => {
    const prefixes = parseRoots(skipPrefixes);
    if (prefixes.length === 0) {
      setError("Add at least one project prefix to prune.");
      return;
    }
    const listed = prefixes.join(", ");
    if (!window.confirm(`Remove sessions whose project starts with ${listed}?`)) return;
    setPruning(true);
    setError(null);
    setSaved(false);
    setPruned(null);
    try {
      const result = await api.pruneSessions(prefixes);
      applyForm(result.settings);
      setPruned(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPruning(false);
    }
  };

  return (
    <div className="absolute inset-0 z-30 flex justify-end bg-black/40" onClick={onClose}>
      <div
        className="flex h-full w-full max-w-md animate-fadeIn flex-col border-l border-slate-700/60 bg-slate-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-100">Settings</h2>
          <button onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200">
            ✕
          </button>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto p-4 text-sm">
          {!form ? (
            <p className="text-slate-500">{error ?? "loading…"}</p>
          ) : (
            <>
              {form.sessions && (
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Session sources</h3>
                  <p className="mb-2 text-xs text-slate-500">
                    AI tools whose sessions are ingested. Turning one off stops reading its files on the next sync and
                    keeps the sessions already stored.
                  </p>
                  {SESSION_SOURCES.map(({ id, label }) => {
                    const sources = form.sessions!.sources;
                    return (
                      <label key={id} className="mb-1 flex items-center gap-2 text-xs text-slate-300">
                        <input
                          type="checkbox"
                          checked={sources.includes(id)}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              sessions: {
                                ...form.sessions!,
                                sources: e.target.checked ? [...sources, id] : sources.filter((s) => s !== id),
                              },
                            })
                          }
                        />
                        {label}
                      </label>
                    );
                  })}
                  <label className="mt-2 block text-xs text-slate-500">Sync every (minutes)</label>
                  <p className="mb-1 text-xs text-slate-500">
                    How often sessions, notes, and git commits are read. Each sync re-checks every source, so a short
                    interval costs CPU. Example: at 60, a new chat can take up to an hour to show up in search.
                  </p>
                  <input
                    type="number"
                    min={1}
                    value={syncMin}
                    onChange={(e) => setSyncMin(e.target.value)}
                    className="w-24 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                  />
                </section>
              )}
              {form.digest && (
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Rules digest</h3>
                  <p className="mb-2 text-xs text-slate-500">
                    The <span className="font-mono">memorcy.mdc</span> summary is rewritten after every sync that changes
                    something. This timer only rewrites it again in case it was edited or deleted by hand.
                  </p>
                  <label className="block text-xs text-slate-500">Rewrite every (minutes)</label>
                  <input
                    type="number"
                    min={1}
                    value={digestMin}
                    onChange={(e) => setDigestMin(e.target.value)}
                    className="w-24 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                  />
                </section>
              )}
              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Notes vault</h3>
                <p className="mb-2 text-xs text-slate-500">
                  Deliberate writing. One folder per line. Example: add <span className="font-mono">~/Documents</span> to
                  treat it as a vault.
                </p>
                <label className="mb-2 flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={form.notes.enabled}
                    onChange={(e) => setForm({ ...form, notes: { ...form.notes, enabled: e.target.checked } })}
                  />
                  Index notes
                </label>
                <textarea
                  value={notesRoots}
                  onChange={(e) => setNotesRoots(e.target.value)}
                  rows={3}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
                <label className="mt-2 block text-xs text-slate-500">Extensions</label>
                <input
                  value={notesExts}
                  onChange={(e) => setNotesExts(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
                <div className="mt-2 space-y-1 text-xs text-slate-300">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.notes.infer}
                      onChange={(e) => setForm({ ...form, notes: { ...form.notes, infer: e.target.checked } })}
                    />
                    Infer structure and decisions
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.notes.wikilinks}
                      onChange={(e) => setForm({ ...form, notes: { ...form.notes, wikilinks: e.target.checked } })}
                    />
                    Parse [[wikilinks]]
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.notes.mentions}
                      onChange={(e) => setForm({ ...form, notes: { ...form.notes, mentions: e.target.checked } })}
                    />
                    Link named files
                  </label>
                </div>
              </section>

              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Files index</h3>
                <p className="mb-2 text-xs text-slate-500">
                  Searchable markdown and text under these trees. Walks on its own timer. Note vaults are skipped.
                </p>
                <label className="mb-2 flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={form.files.enabled}
                    onChange={(e) => setForm({ ...form, files: { ...form.files, enabled: e.target.checked } })}
                  />
                  Index files
                </label>
                <textarea
                  value={filesRoots}
                  onChange={(e) => setFilesRoots(e.target.value)}
                  rows={3}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
                <label className="mt-2 block text-xs text-slate-500">Walk every (minutes)</label>
                <input
                  type="number"
                  min={1}
                  value={intervalMin}
                  onChange={(e) => setIntervalMin(e.target.value)}
                  className="w-24 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
                <label className="mt-2 block text-xs text-slate-500">Extensions</label>
                <input
                  value={filesExts}
                  onChange={(e) => setFilesExts(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
              </section>

              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Session prune</h3>
                <p className="mb-2 text-xs text-slate-500">
                  Cursor project folders whose name starts with one of these prefixes are not ingested.
                  One prefix per line. Example: <span className="font-mono">tmp-cursor-chat-</span> is the
                  empty-temp drafting call from the eval harness.
                </p>
                <textarea
                  value={skipPrefixes}
                  onChange={(e) => setSkipPrefixes(e.target.value)}
                  rows={3}
                  spellCheck={false}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
                <button
                  disabled={!form || pruning || busy}
                  onClick={() => void prune()}
                  className="mt-2 w-full rounded-lg border border-rose-800 bg-rose-950 px-3 py-2 text-xs font-medium text-rose-200 hover:bg-rose-900 disabled:opacity-40"
                >
                  {pruning ? "Pruning…" : "Prune matching sessions"}
                </button>
              </section>

              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Backlog skip</h3>
                <p className="mb-2 text-xs text-slate-500">
                  Plan, spec, and RFC files whose path contains one of these are left out of My Backlog.
                  One per line, case does not matter. Example: <span className="font-mono">/archive/</span>.
                  Applies after the next files walk.
                </p>
                <textarea
                  value={backlogSkip}
                  onChange={(e) => setBacklogSkip(e.target.value)}
                  rows={4}
                  spellCheck={false}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
              </section>

              {embeddings && (
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Semantic search</h3>
                  <p className="mb-2 text-xs text-slate-500">
                    {embeddings.mode === "none"
                      ? "Off (MEM_EMBED=none). Search matches keywords only."
                      : "Search matches meaning as well as keywords. The daemon embeds new rows in the background."}
                  </p>
                  {embeddings.model && (
                    <dl className="mb-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                      <dt className="text-slate-500">Embedder</dt>
                      <dd className="break-all font-mono text-slate-300">
                        {embeddings.mode}, {embeddings.model} ({embeddings.dim} dims)
                      </dd>
                    </dl>
                  )}
                  {embeddings.coverage.length > 0 && (
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-slate-500">
                          <th className="text-left font-normal">Table</th>
                          <th className="text-right font-normal">Embedded</th>
                          <th className="text-right font-normal">Waiting</th>
                        </tr>
                      </thead>
                      <tbody className="text-slate-300">
                        {embeddings.coverage.map((c) => (
                          <tr key={c.table}>
                            <td>{c.table === "document_chunk" ? "note chunks" : c.table}</td>
                            <td className="text-right font-mono">
                              {c.embedded.toLocaleString()} of {c.rows.toLocaleString()}
                            </td>
                            <td className={`text-right font-mono ${c.rows > c.embedded ? "text-amber-300" : "text-slate-500"}`}>
                              {(c.rows - c.embedded).toLocaleString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </section>
              )}

              {archive && (
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Session archive</h3>
                  <p className="mb-2 text-xs text-slate-500">
                    Compressed snapshots of the AI tools' own session files, kept even after the tools delete them.
                    {archive.enabled
                      ? ` Every ${Math.round(archive.intervalMs / 60_000)} minutes.`
                      : " Snapshots are off (MEM_ARCHIVE=false)."}{" "}
                    Restore with <span className="font-mono">memorcy archive restore</span> or from a session panel.
                  </p>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                    <dt className="text-slate-500">Folder</dt>
                    <dd className="break-all font-mono text-slate-300">{archive.dir}</dd>
                    <dt className="text-slate-500">Snapshots</dt>
                    <dd className="text-slate-300">
                      {archive.summary.snapshots}
                      {archive.summary.last && `, last ${new Date(archive.summary.last.takenAt).toLocaleString()}`}
                    </dd>
                    <dt className="text-slate-500">Files</dt>
                    <dd className="text-slate-300">{archive.summary.files} ({archive.summary.deleted} deleted at source)</dd>
                    <dt className="text-slate-500">Sessions</dt>
                    <dd className="text-slate-300">
                      {archive.summary.sessions} ({archive.summary.deletedSessions} deleted at source)
                    </dd>
                  </dl>
                </section>
              )}
            </>
          )}
        </div>

        <div className="border-t border-slate-800 p-4">
          {error && <p className="mb-2 text-xs text-rose-400">{error}</p>}
          {saved && (
            <p className="mb-2 text-xs text-emerald-400">
              Saved. Sessions, notes, and session prefixes apply on the next sync. Files on the next walk (or after
              the interval you set).
            </p>
          )}
          {pruned && (
            <p className="mb-2 text-xs text-emerald-400">
              Removed {pruned.sessions} sessions, {pruned.projects} projects, {pruned.files} files that nothing else referenced.
            </p>
          )}
          <button
            disabled={!form || busy}
            onClick={() => void save()}
            className="w-full rounded-lg bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-40"
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
