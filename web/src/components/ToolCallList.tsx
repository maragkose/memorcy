import { useEffect, useState } from "react";
import { api, type ToolCallItem } from "../api.ts";

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

function ToolCallRow({ call }: { call: ToolCallItem }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const showFull = () => {
    setLoading(true);
    api
      .toolCallResult(call.id)
      .then((r) => setFull(r.result))
      .catch((e: Error) => setFull(`Could not load the full result: ${e.message}`))
      .finally(() => setLoading(false));
  };

  return (
    <li className="rounded border border-slate-800 bg-slate-900/60 text-[11px]">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-2 py-1 text-left hover:bg-slate-800/60">
        <span className="shrink-0 rounded bg-slate-800 px-1 font-semibold text-slate-300" title={call.name}>{call.tool}</span>
        <span className="truncate font-mono text-slate-400">{call.args || call.name}</span>
        {call.isError && <span className="shrink-0 rounded bg-rose-500/20 px-1 text-rose-300">error</span>}
        <span className="ml-auto shrink-0 text-[10px] text-slate-500">{call.resultBytes > 0 ? size(call.resultBytes) : ""}</span>
      </button>
      {open && (
        <div className="border-t border-slate-800 p-2">
          {call.ts && <p className="mb-1 text-[10px] text-slate-500">{new Date(call.ts).toLocaleString()}</p>}
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-slate-300">
            {full ?? (call.excerpt || "(no result)")}
          </pre>
          {full === null && (call.truncated || call.excerpt.endsWith("…")) && (
            <button
              onClick={showFull}
              disabled={loading}
              className="mt-1.5 rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700 disabled:opacity-50"
            >
              {loading ? "Loading…" : "Show full"}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export default function ToolCallList({ sessionId }: { sessionId: string }) {
  const [calls, setCalls] = useState<ToolCallItem[]>([]);
  const [total, setTotal] = useState(0);

  useEffect(() => {
    setCalls([]);
    setTotal(0);
    api
      .toolCalls(sessionId)
      .then((r) => {
        setCalls(r.calls);
        setTotal(r.total);
      })
      .catch(() => setCalls([]));
  }, [sessionId]);

  const more = () => api.toolCalls(sessionId, calls.length).then((r) => setCalls((c) => [...c, ...r.calls]));

  if (total === 0) return null;
  return (
    <section>
      <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
        Tool calls ({total})
      </h3>
      <ul className="space-y-1">
        {calls.map((c) => (
          <ToolCallRow key={c.id} call={c} />
        ))}
      </ul>
      {calls.length < total && (
        <button onClick={more} className="mt-1.5 rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700">
          Show {Math.min(100, total - calls.length)} more of {total - calls.length}
        </button>
      )}
    </section>
  );
}
