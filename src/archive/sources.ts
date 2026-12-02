/**
 * What the archive keeps: each AI tool's own session files, as data. Paths are
 * relative to the source root with `/` separators.
 */
import os from "node:os";
import path from "node:path";
import { appSupport } from "../core/config.ts";

export interface ArchiveSource {
  id: string;
  label: string;
  root: string;
  /** Whether a relative file path is kept. */
  include(rel: string): boolean;
  /** Directories (relative) not worth descending into. */
  skipDir?(rel: string): boolean;
  /** The memorcy session key the file belongs to, when there is one. */
  sessionKey?(rel: string): string | null;
}

/** SQLite side files are folded into the consistent copy of their database. */
const SQLITE_SIDE = /-(wal|shm|journal)$/;

export const isSqlite = (rel: string) => /\.(db|vscdb|sqlite3?)$/.test(rel);

const parts = (rel: string) => rel.split("/");

export function archiveSources(home = os.homedir()): ArchiveSource[] {
  return [
    {
      id: "cursor-projects",
      label: "Cursor transcripts and project state",
      root: path.join(home, ".cursor/projects"),
      include: () => true,
      sessionKey: (rel) => {
        const p = parts(rel);
        return p[1] === "agent-transcripts" && p[2] ? `cursor::${p[2].replace(/\.jsonl$/, "")}` : null;
      },
    },
    {
      id: "cursor-chats",
      label: "Cursor chat databases",
      root: path.join(home, ".cursor/chats"),
      include: () => true,
      sessionKey: (rel) => {
        const p = parts(rel);
        return p.length === 3 ? `cursor::${p[1]}` : null;
      },
    },
    {
      id: "cursor-extra",
      label: "Cursor plans and AI code tracking",
      root: path.join(home, ".cursor"),
      include: (rel) => rel.startsWith("plans/") || rel.startsWith("ai-tracking/"),
      skipDir: (rel) => !["plans", "ai-tracking"].includes(parts(rel)[0]!),
    },
    {
      id: "cursor-state",
      label: "Cursor editor state (composer, bubbles, checkpoints)",
      root: path.join(appSupport(home), "Cursor/User"),
      include: (rel) => {
        const p = parts(rel);
        if (rel === "globalStorage/state.vscdb") return true;
        return p[0] === "workspaceStorage" && p.length === 3 && (p[2] === "state.vscdb" || p[2] === "workspace.json");
      },
      skipDir: (rel) => {
        const p = parts(rel);
        return !(p[0] === "globalStorage" && p.length === 1) && !(p[0] === "workspaceStorage" && p.length <= 2);
      },
    },
    {
      id: "copilot-cli",
      label: "GitHub Copilot CLI sessions",
      root: path.join(home, ".copilot"),
      include: (rel) => rel.startsWith("session-state/") || rel === "session-store.db" || rel.endsWith("sessions-state.json"),
      skipDir: (rel) => !rel.startsWith("session-state"),
      sessionKey: (rel) => {
        const p = parts(rel);
        if (p[0] !== "session-state") return null;
        if (p.length > 2) return `copilot::${p[1]}`;
        return p[1]?.endsWith(".jsonl") ? `copilot::${p[1].slice(0, -6)}` : null;
      },
    },
    {
      id: "vscode-copilot",
      label: "VS Code Copilot Chat",
      root: path.join(appSupport(home), "Code/User"),
      include: (rel) => {
        const p = parts(rel);
        if (p[0] === "globalStorage") return p[1] === "github.copilot-chat";
        return p[0] === "workspaceStorage" && (p[2] === "chatSessions" || p[2] === "chatEditingSessions" || p[2] === "workspace.json");
      },
      skipDir: (rel) => {
        const p = parts(rel);
        if (p[0] === "globalStorage") return p.length >= 2 && p[1] !== "github.copilot-chat";
        if (p[0] === "workspaceStorage") return p.length >= 3 && p[2] !== "chatSessions" && p[2] !== "chatEditingSessions";
        return true;
      },
      sessionKey: (rel) => {
        const p = parts(rel);
        return p[2] === "chatSessions" && p[3] ? `vscode-copilot::${p[3].replace(/\.jsonl?$/, "")}` : null;
      },
    },
    {
      id: "claude",
      label: "Claude Code sessions",
      root: path.join(home, ".claude"),
      include: (rel) => rel.startsWith("projects/") || rel.startsWith("todos/") || rel === "history.jsonl",
      skipDir: (rel) => !["projects", "todos"].includes(parts(rel)[0]!),
      sessionKey: (rel) => {
        const p = parts(rel);
        return p[0] === "projects" && p.length === 3 && p[2]!.endsWith(".jsonl") ? `claude::${p[2]!.slice(0, -6)}` : null;
      },
    },
    {
      id: "grok",
      label: "Grok CLI sessions",
      root: path.join(home, ".grok"),
      // Conversation and metadata only: the session dirs also hold system prompts, tool schemas and locks.
      include: (rel) => {
        const p = parts(rel);
        return p[0] === "sessions" && p.length >= 4 && ["summary.json", "chat_history.jsonl", "updates.jsonl", "plan.json"].includes(p[p.length - 1]!);
      },
      skipDir: (rel) => parts(rel)[0] !== "sessions",
      sessionKey: (rel) => {
        const p = parts(rel);
        return p[0] === "sessions" && p.length === 4 ? `grok::${p[2]}` : null;
      },
    },
  ];
}

/** Sources enabled by config; `ids` empty means all. */
export function enabledSources(ids: string[], home?: string): ArchiveSource[] {
  const all = archiveSources(home);
  if (ids.length === 0) return all;
  const unknown = ids.filter((id) => !all.some((s) => s.id === id));
  if (unknown.length) throw new Error(`unknown archive source: ${unknown.join(", ")} (known: ${all.map((s) => s.id).join(", ")})`);
  return all.filter((s) => ids.includes(s.id));
}

export function keepFile(src: ArchiveSource, rel: string, exclude: string[]): boolean {
  return !SQLITE_SIDE.test(rel) && src.include(rel) && !exclude.some((x) => rel.includes(x));
}
