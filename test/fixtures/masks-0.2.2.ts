// The masks of 0.2.2 (src/redact.ts), frozen as they were before some got a condition that skips a start which must fail:
// what the ones in src must still answer (test/linear-masks.test.ts). A mask changed on purpose is changed here too.
const anyCase = (w: string) => w.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const SECRET_END = ["password", "passwd", "secret", "token", "api[-_]?key", "secret[-_]?key", "access[-_]?key", "private[-_]?key"];
const SECRET_NAME = `[A-Za-z0-9_-]*(?:${SECRET_END.map(anyCase).join("|")})`;
const FROM_SHELL = String.raw`"?\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})(?=["\s,;&]|$)|"?\$\(`;
const TOKEN_LIKE = String.raw`(?=[^\s,;&"'\x60]*\d)[^\s,;&"'\x60]{6,}|[^\s,;&"'\x60]{16,}`;
const DQ = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
const MASKS: [RegExp, (span: string, key: string) => string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, () => "[REDACTED PRIVATE KEY]"],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|ek_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16})\b/g, () => "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, () => "[REDACTED]"],
  [/\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[0-9A-Za-z_-]{20,}|npm_[0-9A-Za-z]{20,}|hf_[0-9A-Za-z]{20,})/g, () => "[REDACTED]"],
  [/\b(Authorization["']?\s*:\s*["']?Bearer\s+)[^\s"'`]+/gi, (_, key) => `${key}[REDACTED]`],
  [new RegExp(String.raw`\b(Bearer\s+\x60?)(?:${TOKEN_LIKE})`, "gi"), (_, key) => `${key}[REDACTED]`],
  [/\b((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?Basic\s+)[^\s"'`]+/gi, (_, key) => `${key}[REDACTED]`],
  [/\b((?:postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?):\/\/[^:/@\s]+:)[^@\s]+@/g, (_, key) => `${key}[REDACTED]@`],
  [new RegExp(String.raw`(?<=^[ \t]*(?:[-*][ \t]+)?(?:export[ \t]+)?)(["']?${SECRET_NAME}["']?[ \t]*[:=][ \t]*)(?!${FROM_SHELL}|["'\x60]|\[REDACTED)\S+(?=[ \t]*$)`, "gm"), (_, key) => `${key}[REDACTED]`],
  [new RegExp(String.raw`\b(password|token)\s*=\s*(?!${FROM_SHELL}|["']?\[REDACTED)(?:\$?${DQ}|\$?'[^'\r\n]*'|(?<=:\/\/[^\s"'@]*)[^\s,;&"'@]*|[^\s,;&"']+)`, "gi"), (_, key) => `${key}=[REDACTED]`],
  [new RegExp(String.raw`\b(${SECRET_NAME})=(?!${FROM_SHELL}|["']?\[REDACTED)(?:\$?${DQ}|\$?'[^'\r\n]*'|\$?[^\s,;&"'$]+)`, "g"), (_, key) => `${key}=[REDACTED]`],
  [new RegExp(String.raw`\b(${SECRET_NAME}\s*=\s*)(?!${FROM_SHELL}|["']?\[REDACTED)(?:${DQ}|'[^'\r\n]*'|\x60[^\x60\r\n]*\x60|${TOKEN_LIKE})`, "g"), (_, key) => `${key}[REDACTED]`],
  [new RegExp(String.raw`\b([A-Za-z0-9_]*${anyCase("key")}\s*=\s*)(?!["']?\[REDACTED)(["']?)(?=[^\s,;&"']*\d)(?=[^\s,;&"']*[A-Za-z])[^\s,;&"']{12,}\2`, "g"), (_, key) => `${key}[REDACTED]`],
  [new RegExp(String.raw`((["'])${SECRET_NAME}\2\s*:\s*)(?!["']\[REDACTED)(?:${DQ}|'(?:[^'\\\r\n]|\\.)*')`, "g"), (span, key) => `${key}${span[key.length]}[REDACTED]${span[key.length]}`],
  [new RegExp(String.raw`\b(${SECRET_NAME}(?:["']\s*:\s*|\s*:\s+))(?!${FROM_SHELL}|["']?\[REDACTED)(?:${DQ}|'[^'\r\n]*'|\x60[^\x60\r\n]*\x60|${TOKEN_LIKE})`, "g"), (_, key) => `${key}[REDACTED]`],
  [/\b([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:/@\s]+:)(?![^@\s/?#]*\[REDACTED\])[^@\s/?#]+@/g, (_, key) => `${key}[REDACTED]@`],
];

export function mask(text: string, seen?: (span: string) => void): string {
  for (const [re, to] of MASKS) {
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    re.lastIndex = 0;
    text = text.replace(re, (span: string, key: string) => { seen?.(span); return to(span, key); });
  }
  return text;
}
