import { useEffect, useState } from "react";
import { api, type DocumentDetail } from "../api.ts";
import { projectColor } from "../lib/colors.ts";

interface Props {
  path: string | null;
  onClose: () => void;
}

export default function DocumentPanel({ path, onClose }: Props) {
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!path) return;
    setLoading(true);
    setDetail(null);
    api
      .document(path)
      .then(setDetail)
      .catch(() => setDetail(null))
      .finally(() => setLoading(false));
  }, [path]);

  if (!path) return null;

  return (
    <div className="absolute inset-y-0 right-0 z-20 flex w-full max-w-lg animate-fadeIn flex-col border-l border-slate-700/60 bg-slate-950/95 shadow-2xl backdrop-blur">
      <div className="flex items-start justify-between gap-3 border-b border-slate-800 p-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase bg-slate-700/50 text-slate-300">
              {detail?.corpus === "note" ? "note" : "file"}
            </span>
            {detail?.project && (
              <span
                className="inline-block rounded px-2 py-0.5 text-[11px] font-medium"
                style={{ background: `${projectColor(detail.project)}22`, color: projectColor(detail.project) }}
              >
                {detail.project}
              </span>
            )}
          </div>
          <h2 className="mt-1 text-sm font-semibold leading-snug text-slate-100">
            {loading ? "Loading…" : detail?.title ?? path.split("/").pop()}
          </h2>
          <p className="mt-0.5 break-all font-mono text-[11px] text-slate-500">{path}</p>
          {detail?.mtime && (
            <p className="mt-0.5 text-xs text-slate-500">{new Date(detail.mtime).toLocaleString()}</p>
          )}
        </div>
        <button onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200">
          ✕
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {detail?.headings && detail.headings.length > 0 && (
          <section>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Headings</h3>
            <ul className="space-y-0.5 text-xs text-slate-400">
              {detail.headings.slice(0, 20).map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          </section>
        )}
        {detail?.tags && detail.tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {detail.tags.map((t) => (
              <span key={t} className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-400">
                {t}
              </span>
            ))}
          </div>
        )}
        <section>
          <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Content</h3>
          {loading ? (
            <p className="text-sm text-slate-500">loading…</p>
          ) : detail?.content ? (
            <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-slate-300">
              {detail.content}
            </pre>
          ) : (
            <p className="text-sm text-slate-500">No extracted text (binary, empty, or skipped).</p>
          )}
        </section>
      </div>
    </div>
  );
}
