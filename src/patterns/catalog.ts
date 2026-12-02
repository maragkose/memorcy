/**
 * Path-token catalog for the libraries extractor.
 * Match is case-insensitive against path segments and filenames.
 * Extra tokens come from MEM_PATTERNS_LIBS_EXTRA.
 */

export interface LibEntry {
  id: string;
  name: string;
  tokens: string[];
  /** Override the generic "do not add a competing library" instruction. */
  action?: string;
}

export const LIB_CATALOG: LibEntry[] = [
  {
    id: "surrealdb",
    name: "SurrealDB",
    tokens: ["surrealdb", "surreal"],
    action: "In this repo the store is SurrealDB; do not add a second database unless asked.",
  },
  {
    id: "redis",
    name: "Redis",
    tokens: ["redis", "redisson", "ioredis"],
    action: "In this repo the store is Redis; do not add a second database unless asked.",
  },
  { id: "react", name: "React", tokens: ["react", "react-dom", "react-native"] },
  { id: "zod", name: "Zod", tokens: ["zod"] },
  { id: "vite", name: "Vite", tokens: ["vite"] },
  { id: "tailwind", name: "Tailwind", tokens: ["tailwind", "tailwindcss"] },
  { id: "gtest", name: "GoogleTest", tokens: ["gtest", "gmock", "googletest"] },
  { id: "catch2", name: "Catch2", tokens: ["catch2"] },
  { id: "nlohmann", name: "nlohmann/json", tokens: ["nlohmann"] },
  { id: "boost", name: "Boost", tokens: ["boost"] },
  { id: "redisson", name: "Redisson", tokens: ["redisson"] },
  { id: "cmake", name: "CMake", tokens: ["cmakelists", "cmake"] },
  { id: "pytest", name: "pytest", tokens: ["pytest"] },
  { id: "express", name: "Express", tokens: ["express"] },
  { id: "fastapi", name: "FastAPI", tokens: ["fastapi"] },
  { id: "django", name: "Django", tokens: ["django"] },
  { id: "sqlalchemy", name: "SQLAlchemy", tokens: ["sqlalchemy"] },
  { id: "protobuf", name: "Protocol Buffers", tokens: ["protobuf", "proto"] },
];

function tokensOf(path: string): string[] {
  return path
    .toLowerCase()
    .split(/[^a-z0-9._+-]+/)
    .filter(Boolean);
}

/** First catalog hit for a path, or undefined. Extra ids are treated as their own names. */
export function matchLib(path: string, catalog: LibEntry[]): LibEntry | undefined {
  const toks = tokensOf(path);
  const set = new Set(toks);
  const base = (path.split("/").pop() ?? "").toLowerCase();
  for (const e of catalog) {
    for (const t of e.tokens) {
      const tl = t.toLowerCase();
      if (set.has(tl) || base === tl) return e;
    }
  }
  return undefined;
}

export function catalogWithExtra(extra: string[]): LibEntry[] {
  const out = [...LIB_CATALOG];
  const known = new Set(out.map((e) => e.id));
  for (const raw of extra) {
    const id = raw.trim().toLowerCase();
    if (!id || known.has(id)) continue;
    known.add(id);
    out.push({ id, name: raw.trim(), tokens: [id] });
  }
  return out;
}

export function libAction(e: LibEntry): string {
  return e.action ?? `This project uses ${e.name}; do not add a competing library unless asked.`;
}
