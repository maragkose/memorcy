import { useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D from "react-force-graph-2d";
import ForceGraph3D from "react-force-graph-3d";
import type { GraphData } from "../api.ts";
import { nodeColor } from "../lib/colors.ts";
import { buildLayout, LAYOUT_LABELS, type DNode, type LayoutMode } from "../lib/repos.ts";

function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      setSize({ w: Math.max(1, r.width), h: Math.max(1, r.height) });
    });
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return { ref, size };
}

interface Props {
  data: GraphData;
  highlight: Set<string>;
  onSelectSession: (metaId: string) => void;
}

const LAYOUTS: LayoutMode[] = ["original", "repos", "hub", "constellation"];

export default function GraphView({ data, highlight, onSelectSession }: Props) {
  const { ref, size } = useSize<HTMLDivElement>();
  const [mode, setMode] = useState<"2d" | "3d">("2d");
  const [layout, setLayout] = useState<LayoutMode>("original");
  const [showFiles, setShowFiles] = useState(true);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const fgRef = useRef<any>(null);
  const fitted = useRef(false);

  const pinned = layout === "hub" || layout === "constellation";
  const filesUsed = layout !== "constellation";

  // Build the selected layout (clone so the force-graph lib can mutate its copy).
  const graph = useMemo(() => buildLayout(layout, data, showFiles), [data, layout, showFiles]);
  const maxWeight = useMemo(
    () => Math.max(1, ...graph.links.map((l) => l.weight ?? 0)),
    [graph],
  );

  const hasHl = highlight.size > 0;
  const dim = (n: DNode) => hasHl && !highlight.has(n.id);

  // Link styling shared by 2D/3D; "shared" (constellation) width scales with overlap.
  const linkColor = (l: any) =>
    l.kind === "shared"
      ? `rgba(125,211,252,${(0.14 + ((l.weight ?? 1) / maxWeight) * 0.5).toFixed(2)})`
      : l.kind === "about"
        ? "rgba(148,163,184,0.35)"
        : "rgba(59,130,246,0.18)";
  const linkWidth = (l: any) =>
    l.kind === "shared" ? 0.4 + ((l.weight ?? 1) / maxWeight) * 5.5 : l.kind === "about" ? 1.2 : 0.5;

  // Click: select the session, then zoom/fly the camera in to focus the node.
  const onClick = (n: any) => {
    if (n?.type === "session") onSelectSession(String(n.id).replace(/^session:/, ""));
    const fg = fgRef.current;
    if (!fg) return;
    if (mode === "2d") {
      fg.centerAt?.(n.x, n.y, 600);
      const cur = fg.zoom?.() ?? 1;
      fg.zoom?.(Math.max(cur, 5), 600);
    } else {
      const dist = 140;
      const h = Math.hypot(n.x || 0, n.y || 0, n.z || 0) || 1;
      const r = 1 + dist / h;
      fg.cameraPosition?.({ x: (n.x || 0) * r, y: (n.y || 0) * r, z: (n.z || 0) * r }, n, 800);
    }
  };

  useEffect(() => {
    fitted.current = false; // refit once after the new layout settles
    const fg = fgRef.current;
    if (!fg?.d3Force) return;
    // Pinned layouts (hub/constellation) fix every node via fx/fy, so charge is
    // irrelevant; for the force layouts, loosen repulsion then settle fast so the
    // running simulation stops burning CPU (the old main source of sluggishness).
    fg.d3Force("charge")?.strength(mode === "3d" ? -80 : -110);
    fg.d3VelocityDecay?.(0.4);
    fg.d3AlphaDecay?.(pinned ? 0.2 : 0.06);
    // Pinned layouts run 0 ticks, so onEngineStop may not fire — fit explicitly.
    if (pinned) {
      const t = setTimeout(() => { fitted.current = true; fgRef.current?.zoomToFit?.(500, 60); }, 120);
      return () => clearTimeout(t);
    }
  }, [mode, graph, pinned]);

  return (
    <div ref={ref} className="relative h-full w-full" style={{ cursor: hoverId ? "pointer" : "default" }}>
      {mode === "2d" ? (
        <ForceGraph2D
          ref={fgRef}
          width={size.w}
          height={size.h}
          graphData={graph}
          backgroundColor="#05070d"
          cooldownTicks={pinned ? 0 : 90}
          cooldownTime={pinned ? 0 : 6000}
          warmupTicks={pinned ? 0 : 20}
          nodeRelSize={4}
          nodeVal={(n: any) => n.val}
          linkColor={linkColor}
          linkWidth={linkWidth}
          onNodeClick={onClick}
          onNodeHover={(n: any) => setHoverId(n ? String(n.id) : null)}
          onEngineStop={() => { if (!fitted.current) { fitted.current = true; fgRef.current?.zoomToFit?.(600, 60); } }}
          nodeCanvasObject={(n: any, ctx, scale) => {
            const r = Math.max(2, Math.sqrt(n.val) * 2.2);
            const faded = dim(n);
            const isHover = hoverId === n.id;
            ctx.globalAlpha = faded ? 0.15 : 1;
            const col = nodeColor(n);
            ctx.beginPath();
            ctx.arc(n.x, n.y, r, 0, 2 * Math.PI);
            ctx.fillStyle = col;
            ctx.fill();
            // Highlight/hover = cheap stroke ring (shadowBlur is very costly per frame).
            if (highlight.has(n.id) || isHover) {
              ctx.lineWidth = Math.max(0.6, r * 0.35);
              ctx.strokeStyle = "#e5e9f0";
              ctx.stroke();
            }
            // Labels: projects/repos always; sessions once mildly zoomed; files when
            // zoomed in close; plus whatever is hovered/highlighted regardless of zoom.
            const showLabel =
              n.type === "project" ||
              highlight.has(n.id) ||
              isHover ||
              (n.type === "session" && scale > 1.5) ||
              (n.type === "file" && scale > 3);
            if (showLabel) {
              const base = n.type === "project" ? 5 : n.type === "session" ? 3.5 : 3;
              const fs = Math.max(3, base / Math.min(scale, 1.4) + 3);
              ctx.font = `${fs}px ui-sans-serif, system-ui`;
              ctx.fillStyle = faded ? "rgba(229,233,240,0.3)" : isHover ? "#ffffff" : "#e5e9f0";
              ctx.textAlign = "center";
              const label = String(n.label).slice(0, 40);
              ctx.fillText(label, n.x, n.y + r + fs);
            }
            ctx.globalAlpha = 1;
          }}
          nodePointerAreaPaint={(n: any, color, ctx) => {
            const r = Math.max(4, Math.sqrt(n.val) * 2.2 + 2);
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(n.x, n.y, r, 0, 2 * Math.PI);
            ctx.fill();
          }}
        />
      ) : (
        <ForceGraph3D
          ref={fgRef}
          width={size.w}
          height={size.h}
          graphData={graph}
          backgroundColor="#05070d"
          cooldownTicks={pinned ? 0 : 90}
          cooldownTime={pinned ? 0 : 7000}
          warmupTicks={pinned ? 0 : 10}
          nodeRelSize={5}
          nodeVal={(n: any) => n.val}
          nodeColor={(n: any) => (dim(n) ? "#1e293b" : nodeColor(n))}
          nodeOpacity={0.95}
          nodeResolution={10}
          nodeLabel={(n: any) => `${n.type}: ${n.label}`}
          linkColor={linkColor}
          linkOpacity={0.8}
          linkWidth={(l: any) => (l.kind === "shared" ? 0.5 + ((l.weight ?? 1) / maxWeight) * 4 : 0)}
          onNodeClick={onClick}
          onNodeHover={(n: any) => setHoverId(n ? String(n.id) : null)}
          onEngineStop={() => { if (!fitted.current) { fitted.current = true; fgRef.current?.zoomToFit?.(700, 70); } }}
        />
      )}

      {/* Controls */}
      <div className="absolute right-3 top-3 flex flex-col gap-2 animate-fadeIn">
        <select
          value={layout}
          onChange={(e) => setLayout(e.target.value as LayoutMode)}
          className="rounded-lg border border-slate-700/60 bg-slate-900/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 backdrop-blur outline-none transition hover:bg-slate-800 focus:border-sky-500/60"
          title="Graph layout"
        >
          {LAYOUTS.map((l) => (
            <option key={l} value={l} className="bg-slate-900 text-slate-200">
              {LAYOUT_LABELS[l]}
            </option>
          ))}
        </select>
        <div className="flex overflow-hidden rounded-lg border border-slate-700/60 bg-slate-900/70 backdrop-blur">
          {(["2d", "3d"] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`px-3 py-1.5 text-xs font-medium transition ${
                mode === m ? "bg-sky-500/90 text-white" : "text-slate-300 hover:bg-slate-800"
              }`}
            >
              {m.toUpperCase()}
            </button>
          ))}
        </div>
        {filesUsed && (
          <button
            onClick={() => setShowFiles((v) => !v)}
            className={`rounded-lg border border-slate-700/60 px-3 py-1.5 text-xs font-medium backdrop-blur transition ${
              showFiles ? "bg-slate-800/80 text-slate-200" : "bg-slate-900/70 text-slate-400 hover:bg-slate-800"
            }`}
          >
            {showFiles ? "Hide files" : "Show files"}
          </button>
        )}
        <button
          onClick={() => fgRef.current?.zoomToFit?.(600, 60)}
          className="rounded-lg border border-slate-700/60 bg-slate-900/70 px-3 py-1.5 text-xs font-medium text-slate-300 backdrop-blur transition hover:bg-slate-800"
        >
          Fit
        </button>
      </div>

      {/* Legend */}
      <div className="absolute bottom-3 left-3 flex gap-3 rounded-lg border border-slate-700/60 bg-slate-900/70 px-3 py-2 text-xs text-slate-300 backdrop-blur">
        {layout === "constellation" ? (
          <>
            <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-fuchsia-400" />repo</span>
            <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4 rounded bg-sky-300" />shared files</span>
          </>
        ) : (
          <>
            <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-sky-400" />session</span>
            {filesUsed && <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-slate-500" />file</span>}
            <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-fuchsia-400" />{layout === "original" ? "project" : "repo"}</span>
          </>
        )}
      </div>
    </div>
  );
}
