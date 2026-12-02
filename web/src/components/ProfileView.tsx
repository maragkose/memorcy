import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Pattern, type PatternEvidence, type PatternEvidenceItem } from "../api.ts";

interface Props {
  project?: string;
  onSelectSession: (id: string) => void;
}

const KIND_META: Array<{ id: string; label: string; blurb: string }> = [
  { id: "tech", label: "Tech & languages", blurb: "Languages, libraries, and commands, by share of tracked work." },
  { id: "workflow", label: "Workflow", blurb: "How and when you tend to work." },
  { id: "convention", label: "Conventions", blurb: "Patterns in how you commit and lay out code." },
  { id: "recurring_decision", label: "Recurring decisions", blurb: "Decisions, gotchas, and TODOs that keep coming up." },
];

function toDay(v?: string): string {
  if (!v) return "";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

function ScoreBar({ score }: { score: number }) {
  const pct = Math.round(Math.max(0, Math.min(1, score)) * 100);
  const hue = Math.round(pct * 1.2);
  return (
    <div className="h-1.5 w-24 overflow-hidden rounded-full bg-slate-800" title={`confidence ${pct}%`}>
      <div className="h-full rounded-full" style={{ width: `${pct}%`, background: `hsl(${hue} 70% 45%)` }} />
    </div>
  );
}

function sessionIdOf(it: PatternEvidenceItem): string | undefined {
  if (it.type === "session") return it.id;
  if (it.session) return it.session;
  return undefined;
}

export default function ProfileView({ project, onSelectSession }: Props) {
  const [patterns, setPatterns] = useState<Pattern[]>([]);
  const [generated, setGenerated] = useState<string | undefined>();
  const [scopedNote, setScopedNote] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [showMuted, setShowMuted] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [evidence, setEvidence] = useState<Record<string, PatternEvidence>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    api
      .profile(project, true)
      .then((p) => {
        setPatterns(p.patterns);
        setGenerated(p.generated);
        setScopedNote(p.scopedNote);
      })
      .catch(() => setPatterns([]))
      .finally(() => setLoading(false));
  }, [project]);

  useEffect(() => {
    load();
  }, [load]);

  const visible = useMemo(() => patterns.filter((p) => !p.muted), [patterns]);
  const muted = useMemo(() => patterns.filter((p) => p.muted), [patterns]);

  const byKind = useMemo(() => {
    const m = new Map<string, Pattern[]>();
    for (const p of visible) {
      const arr = m.get(p.kind) ?? [];
      arr.push(p);
      m.set(p.kind, arr);
    }
    return m;
  }, [visible]);

  async function toggleOpen(key: string) {
    const next = openKey === key ? null : key;
    setOpenKey(next);
    if (next && !evidence[next]) {
      try {
        const ev = await api.profileEvidence(next);
        setEvidence((prev) => ({ ...prev, [next]: ev }));
      } catch {
        setEvidence((prev) => ({ ...prev, [next]: { key: next, support: 0, shown: 0, items: [] } }));
      }
    }
  }

  async function pref(key: string, state: "pin" | "mute" | "default") {
    setBusy(key);
    try {
      await api.profilePref(key, state);
      load();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mx-auto max-w-4xl">
        <div className="mb-1 flex items-center gap-2">
          <h2 className="text-lg font-semibold text-slate-100">Ways of working</h2>
          <span className="text-xs text-slate-500">
            {visible.length} pattern{visible.length === 1 ? "" : "s"}
          </span>
        </div>
        <p className="mb-2 text-xs text-slate-500">
          Inferred from your sessions, commits, and notes. Deterministic — no model calls.
          {generated && ` Last computed ${toDay(generated)}.`}
        </p>
        {scopedNote && <p className="mb-4 text-xs text-amber-400/80">{scopedNote}</p>}
        <p className="mb-5 text-[11px] text-slate-600">
          Scores: &lt;0.5 hint, ≥0.8 strong default. Click a row for evidence.
        </p>

        {loading ? (
          <p className="text-slate-500">loading…</p>
        ) : visible.length === 0 && muted.length === 0 ? (
          <p className="text-slate-500">
            No patterns yet. The daemon computes these hourly; or run <code className="text-slate-300">memorcy patterns</code>.
          </p>
        ) : (
          <div className="space-y-6">
            {KIND_META.filter((k) => byKind.has(k.id)).map((k) => (
              <section key={k.id}>
                <div className="mb-2">
                  <h3 className="text-sm font-semibold text-slate-200">{k.label}</h3>
                  <p className="text-[11px] text-slate-500">{k.blurb}</p>
                </div>
                <ul className="space-y-2">
                  {(byKind.get(k.id) ?? []).map((p) => (
                    <PatternRow
                      key={p.key}
                      p={p}
                      open={openKey === p.key}
                      evidence={evidence[p.key]}
                      busy={busy === p.key}
                      onToggle={() => toggleOpen(p.key)}
                      onPref={pref}
                      onSelectSession={onSelectSession}
                    />
                  ))}
                </ul>
              </section>
            ))}

            {muted.length > 0 && (
              <section>
                <button
                  type="button"
                  onClick={() => setShowMuted((v) => !v)}
                  className="mb-2 text-xs text-slate-500 hover:text-slate-300"
                >
                  {showMuted ? "Hide" : "Show"} muted ({muted.length})
                </button>
                {showMuted && (
                  <ul className="space-y-2 opacity-70">
                    {muted.map((p) => (
                      <PatternRow
                        key={p.key}
                        p={p}
                        open={openKey === p.key}
                        evidence={evidence[p.key]}
                        busy={busy === p.key}
                        onToggle={() => toggleOpen(p.key)}
                        onPref={pref}
                        onSelectSession={onSelectSession}
                      />
                    ))}
                  </ul>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function PatternRow({
  p,
  open,
  evidence,
  busy,
  onToggle,
  onPref,
  onSelectSession,
}: {
  p: Pattern;
  open: boolean;
  evidence?: PatternEvidence;
  busy: boolean;
  onToggle: () => void;
  onPref: (key: string, state: "pin" | "mute" | "default") => void;
  onSelectSession: (id: string) => void;
}) {
  const text = p.action ?? p.label;
  return (
    <li className="rounded-lg border border-slate-800 bg-slate-900/50">
      <div className="flex items-center gap-3 p-3">
        <button type="button" onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <span className="text-base leading-none">{p.pinned ? "★" : p.symbol ?? "→"}</span>
          <p className="min-w-0 flex-1 truncate text-sm text-slate-200" title={p.label}>
            {text}
          </p>
          <ScoreBar score={p.score} />
          <span
            className="shrink-0 rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400"
            title="supporting evidence items"
          >
            {p.support}
          </span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onPref(p.key, p.pinned ? "default" : "pin")}
          className="shrink-0 rounded px-2 py-0.5 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-slate-200"
        >
          {p.pinned ? "Unpin" : "Pin"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onPref(p.key, p.muted ? "default" : "mute")}
          className="shrink-0 rounded px-2 py-0.5 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-slate-200"
        >
          {p.muted ? "Unmute" : "Mute"}
        </button>
      </div>
      {open && (
        <div className="border-t border-slate-800 px-3 py-2 text-xs text-slate-400">
          <p className="mb-1 font-mono text-[10px] text-slate-600">{p.key}</p>
          {!evidence ? (
            <p>loading evidence…</p>
          ) : evidence.items.length === 0 ? (
            <p>No citations stored (support is a count; evidence cap is 25).</p>
          ) : (
            <>
              <p className="mb-2 text-slate-500">
                Showing {evidence.shown} of {evidence.support}
              </p>
              <ul className="space-y-1">
                {evidence.items.map((it, i) => {
                  const sid = sessionIdOf(it);
                  return (
                    <li key={`${it.type}:${it.id}:${i}`} className="flex gap-2">
                      <span className="w-16 shrink-0 text-slate-600">{it.type}</span>
                      {sid ? (
                        <button
                          type="button"
                          className="min-w-0 truncate text-left text-sky-400 hover:underline"
                          onClick={() => onSelectSession(sid)}
                        >
                          {it.title || it.id}
                        </button>
                      ) : (
                        <span className={it.type === "command" ? "min-w-0 truncate font-mono" : "min-w-0 truncate"}>
                          {it.title || it.id}
                        </span>
                      )}
                      {it.ts && <span className="shrink-0 text-slate-600">{it.ts.slice(0, 10)}</span>}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </li>
  );
}
