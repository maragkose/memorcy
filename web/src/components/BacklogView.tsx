import { useEffect, useRef, useState } from "react";
import { api, type BacklogItem, type BacklogTree } from "../api.ts";
import { projectColor } from "../lib/colors.ts";
import { canonicalRepo } from "../lib/repos.ts";

interface Props {
  project?: string;
  onSelectSession: (id: string) => void;
  onOpenDocument: (path: string) => void;
}

const ACTIVE = "active";

const FILTERS = [
  { id: "", label: "Open + in progress" },
  { id: ACTIVE, label: "Active" },
  { id: "open", label: "Open" },
  { id: "in_progress", label: "In progress" },
  { id: "done", label: "Done" },
  { id: "dropped", label: "Dropped" },
  { id: "open,in_progress,done,dropped", label: "All" },
];

const KIND_LABEL: Record<string, string> = {
  task: "Tasks",
  idea: "Ideas",
  proposal: "Proposals",
  rfc: "RFCs",
  plan: "Plans",
  spec: "Specs",
  activity: "Activities",
};

const STATUS_LABEL: Record<string, string> = {
  open: "open",
  in_progress: "in progress",
  done: "done",
  dropped: "dropped",
};

function sessionMeta(sourceId: string): string {
  const wrapped = sourceId.match(/^session:`(.+)`$/);
  if (wrapped?.[1]) return wrapped[1];
  const plain = sourceId.match(/^session:(.+)$/);
  return plain?.[1] ?? sourceId;
}

function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return "just now";
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export default function BacklogView({ project, onSelectSession, onOpenDocument }: Props) {
  const [tree, setTree] = useState<BacklogTree>({ topics: [], activeDays: 7 });
  const [status, setStatus] = useState("");
  const [showMissing, setShowMissing] = useState(false);
  const [openTopic, setOpenTopic] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [kind, setKind] = useState("activity");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  function load(resetTopic = false) {
    setLoading(true);
    const active = status === ACTIVE;
    api.backlog(project, active ? undefined : status || undefined, { active, missing: showMissing })
      .then((data) => {
        setTree(data);
        const wanted = project ? canonicalRepo(project) : null;
        setOpenTopic((current) => {
          if (!resetTopic && current && data.topics.some((t) => t.topic === current)) return current;
          return data.topics.find((t) => t.topic === wanted)?.topic ?? data.topics[0]?.topic ?? null;
        });
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
  }

  const lastProject = useRef(project);
  useEffect(() => {
    load(lastProject.current !== project);
    lastProject.current = project;
  }, [project, status, showMissing]);

  async function run(work: () => Promise<unknown>) {
    setError("");
    try {
      await work();
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const claim = (item: BacklogItem) => run(async () => {
    const res = await api.backlogClaim({ agent: "ui", id: item.id });
    if (!res.item) throw new Error("someone else claimed this item first");
  });

  const move = (item: BacklogItem, next: string) => run(() => api.backlogStatus({ id: item.id, status: next, agent: "ui" }));

  /** Open rows have to be claimed before they can be finished or dropped. */
  const accept = (item: BacklogItem) => run(async () => {
    if (!item.suggested) return;
    if (item.status === "open") {
      const res = await api.backlogClaim({ agent: "ui", id: item.id });
      if (!res.item) throw new Error("someone else claimed this item first");
    }
    if (item.suggested !== "in_progress") {
      await api.backlogStatus({ id: item.id, status: item.suggested, agent: "ui" });
    }
  });

  async function addItem() {
    const value = text.trim();
    if (!value) return;
    await run(async () => {
      await api.backlogAdd({ text: value, kind, project, agent: "ui" });
      setText("");
    });
  }

  function openSource(item: BacklogItem) {
    if (item.source_table === "session" && item.source_id) onSelectSession(sessionMeta(item.source_id));
    if (item.source_table === "document" && item.source_id) onOpenDocument(item.source_id);
  }

  return (
    <div className="h-full overflow-auto p-4 text-sm text-slate-200">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.label}
            onClick={() => setStatus(f.id)}
            className={`rounded-full border px-2 py-0.5 text-xs ${status === f.id ? "border-sky-500 text-sky-300" : "border-slate-700 text-slate-400"}`}
          >
            {f.label}
          </button>
        ))}
        <label className="ml-2 flex items-center gap-1 text-xs text-slate-400">
          <input type="checkbox" checked={showMissing} onChange={(e) => setShowMissing(e.target.checked)} />
          Show rows whose file is gone
        </label>
      </div>
      {status === ACTIVE && (
        <p className="mb-3 text-xs text-slate-500">
          In progress, or touched by a session in the last {tree.activeDays} days.
        </p>
      )}
      <form
        className="mb-4 flex flex-wrap gap-2"
        onSubmit={(e) => { e.preventDefault(); void addItem(); }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Add a task or activity"
          className="min-w-64 flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1"
        />
        <select value={kind} onChange={(e) => setKind(e.target.value)} className="rounded border border-slate-700 bg-slate-900 px-2 py-1">
          {Object.entries(KIND_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <button type="submit" className="rounded border border-slate-600 px-2 py-1 text-xs">Add</button>
      </form>
      {error && <p className="mb-2 text-xs text-rose-300">{error}</p>}
      {loading && <p className="text-slate-500">loading…</p>}
      {!loading && tree.topics.length === 0 && <p className="text-slate-500">No backlog items for this filter.</p>}
      {tree.topics.map((topic) => (
        <section key={topic.topic} className="mb-2 rounded border border-slate-800">
          <button
            className="flex w-full items-center gap-2 px-3 py-2 text-left"
            onClick={() => setOpenTopic(openTopic === topic.topic ? null : topic.topic)}
          >
            <span className="h-2 w-2 rounded-full" style={{ background: projectColor(topic.topic) }} />
            <span className="font-medium">{topic.topic}</span>
            {topic.activeCount > 0 && (
              <span className="rounded bg-amber-900/60 px-1.5 text-xs text-amber-200">{topic.activeCount} active</span>
            )}
            <span className="text-xs text-slate-500">
              {Object.entries(topic.statusCounts).map(([s, n]) => `${n} ${STATUS_LABEL[s] ?? s}`).join(" · ")}
            </span>
          </button>
          {openTopic === topic.topic && (
            <div className="border-t border-slate-800 px-3 py-2">
              {topic.sections.map((section) => (
                <div key={section.kind} className="mb-3">
                  <h3 className="mb-1 text-xs uppercase tracking-wide text-slate-500">{KIND_LABEL[section.kind] ?? section.kind}</h3>
                  <ul className="space-y-1">
                    {section.items.map((item) => (
                      <li key={item.id} className={`flex flex-wrap items-center gap-2 ${item.source_present ? "" : "opacity-50"}`}>
                        <button className="text-left hover:text-sky-300" onClick={() => openSource(item)}>{item.text}</button>
                        <span className="text-xs text-slate-500">
                          {STATUS_LABEL[item.status] ?? item.status}{item.claimed_by ? ` · ${item.claimed_by}` : ""}
                        </span>
                        {item.doc_status && (
                          <span className="rounded border border-slate-700 px-1 text-xs text-slate-400" title="Status line in the file">
                            file: {item.doc_status}
                          </span>
                        )}
                        {item.active && (
                          <button
                            className="rounded bg-amber-900/60 px-1.5 text-xs text-amber-200 hover:bg-amber-800/60"
                            title="Open the latest session that touched this file"
                            onClick={() => item.active && onSelectSession(item.active.session)}
                          >
                            active · {item.active.sessions} session{item.active.sessions === 1 ? "" : "s"} · {ago(item.active.at)}
                          </button>
                        )}
                        {!item.source_present && <span className="text-xs text-slate-500">file gone</span>}
                        {item.suggested && (
                          <button className="text-xs text-amber-300" onClick={() => void accept(item)}>
                            Mark {STATUS_LABEL[item.suggested] ?? item.suggested}
                          </button>
                        )}
                        {item.status === "open" && (
                          <button className="text-xs text-sky-300" onClick={() => void claim(item)}>Claim</button>
                        )}
                        {item.status === "in_progress" && (
                          <>
                            <button className="text-xs text-emerald-300" onClick={() => void move(item, "done")}>Done</button>
                            <button className="text-xs text-slate-400" onClick={() => void move(item, "dropped")}>Drop</button>
                            <button className="text-xs text-slate-400" onClick={() => void move(item, "open")}>Reopen</button>
                          </>
                        )}
                        {(item.status === "done" || item.status === "dropped") && (
                          <button className="text-xs text-slate-400" onClick={() => void move(item, "open")}>Reopen</button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
