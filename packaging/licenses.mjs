#!/usr/bin/env node
/**
 * Licenses of the npm packages memorcy ships (plan/feature-packaging-v1.md, TASK-008).
 * `test/licenses.test.mjs` checks package-lock.json with the same allowlist. The build
 * runs this on the staged node_modules and writes every license text into one file:
 *
 *   node packaging/licenses.mjs <app dir> <output file>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED = new Set(["MIT", "ISC", "0BSD", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "PostgreSQL", "BlueOak-1.0.0", "CC0-1.0"]);

// sharp's prebuilt libvips (dynamically linked LGPL), reached only through the
// optional @huggingface/transformers embedder (MEM_EMBED=transformers).
export const EXCEPTIONS = [{ name: /^@img\/sharp-/, license: "LGPL-3.0-or-later" }];

/** True when an SPDX expression is satisfied by allowed licenses (OR: any side, AND: every side). */
export function allowed(expr, name = "") {
  const extra = new Set(EXCEPTIONS.filter((x) => x.name.test(name)).map((x) => x.license));
  const ok = (e) => {
    e = e.trim().replace(/^\((.*)\)$/, "$1");
    if (/ OR /.test(e)) return e.split(" OR ").some(ok);
    if (/ AND /.test(e)) return e.split(" AND ").every(ok);
    return ALLOWED.has(e) || extra.has(e);
  };
  return Boolean(expr) && ok(expr);
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.|-|$)/i;

function packages(nodeModules, out = []) {
  if (!fs.existsSync(nodeModules)) return out;
  for (const entry of fs.readdirSync(nodeModules).sort()) {
    if (entry.startsWith(".")) continue;
    const dirs = entry.startsWith("@") ? fs.readdirSync(path.join(nodeModules, entry)).sort().map((s) => path.join(nodeModules, entry, s)) : [path.join(nodeModules, entry)];
    for (const dir of dirs) {
      const file = path.join(dir, "package.json");
      if (!fs.existsSync(file)) continue;
      const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
      const license = typeof pkg.license === "string" ? pkg.license : "";
      const texts = fs.readdirSync(dir).filter((f) => LICENSE_FILE.test(f)).sort().map((f) => fs.readFileSync(path.join(dir, f), "utf8").trim());
      out.push({ name: pkg.name ?? path.basename(dir), version: pkg.version ?? "", license, texts });
      packages(path.join(dir, "node_modules"), out);
    }
  }
  return out;
}

function main(appDir, outFile) {
  const all = packages(path.join(appDir, "node_modules"));
  const bad = all.filter((p) => !allowed(p.license, p.name));
  if (bad.length) {
    for (const p of bad) console.error(`not allowed: ${p.name}@${p.version}: ${p.license || "no license field"}`);
    process.exit(1);
  }
  const body = all.map((p) => [`${p.name} ${p.version}`, `License: ${p.license}`, "", p.texts.join("\n\n") || "(the package ships no license file)"].join("\n"));
  fs.writeFileSync(outFile, `Third-party npm packages shipped with memorcy (${all.length})\n\n${body.join("\n\n" + "-".repeat(72) + "\n\n")}\n`);
  console.log(`${all.length} packages, licenses in ${outFile}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  if (process.argv.length !== 4) {
    console.error("usage: node packaging/licenses.mjs <app dir> <output file>");
    process.exit(2);
  }
  main(process.argv[2], process.argv[3]);
}
