/** Pure helpers shared by ingest and the stores. Queries live in `src/store/`. */

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Strip tokens that look like secrets before storing a command. */
export function scrubCommand(text: string): string {
  return text
    .replace(/\b[\w-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|APIKEY)\s*=\s*\S+/gi, (m) => `${m.split("=")[0]}=***`)
    .replace(/--?(?:password|token|secret|api-?key|pass)\s*[=\s]\s*\S+/gi, (m) => m.replace(/\S+$/, "***"));
}

/**
 * Strip secrets from free text (tool output, file contents) before storing it.
 * Unlike scrubCommand this leaves ordinary code like `key = value` alone: only
 * env-style names, auth headers, URL credentials, key blocks and known token
 * formats are replaced.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g, "-----BEGIN $1-----\n***\n-----END $1-----")
    .replace(/\b((?:[A-Z][A-Z0-9_]*)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*)(\s*[=:]\s*)(["']?)[^\s"']+\3/g, "$1$2$3***$3")
    .replace(/\b(Authorization|Proxy-Authorization)(\s*:\s*)(Bearer|Basic|Token)\s+[\w.~+/=-]+/gi, "$1$2$3 ***")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]{20,}=*/g, "$1 ***")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, "$1***@")
    .replace(/(["'](?:password|passwd|secret|token|api_?key|access_?token|client_?secret)["']\s*:\s*["'])[^"']+(["'])/gi, "$1***$2")
    .replace(/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bglpat-[A-Za-z0-9_-]{20,}\b|\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b/g, "***");
}

/** Scrubbed, trimmed, and capped command text, or "" when nothing is left to store. */
export function commandText(text: string): string {
  return scrubCommand(text).trim().slice(0, 2000);
}

export function sessionKey(tool: string, sessionId: string): string {
  return `${tool}::${sessionId}`;
}
