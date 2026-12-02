import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { allowed } from "../packaging/licenses.mjs";

test("production dependencies use permissive licenses (REQ-001)", async () => {
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  const bad = [];
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (!key || pkg.dev || pkg.devOptional) continue;
    const name = key.replace(/.*node_modules\//, "");
    const license = typeof pkg.license === "string" ? pkg.license : "";
    if (!allowed(license, name)) bad.push(`${name}: ${license || "no license field"}`);
  }
  assert.deepEqual(bad, []);
});
