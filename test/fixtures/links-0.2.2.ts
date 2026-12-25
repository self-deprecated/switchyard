// The patterns of 0.2.2 that read links, headings and a page's icons (src/documents.ts, src/icon.ts), frozen as they were:
// what the ones in src must still answer (test/linear-documents.test.ts). One changed on purpose is changed here too.
import { stripCodeFences } from "../../src/documents.ts";

export function normalizeCandidate(raw: string): string | null {
  let s = raw.trim().replace(/^<|>$/g, "");
  if (!s) return null;
  if (/^(?:https?|mailto|data|javascript|t3-context):/i.test(s)) return null;
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.hostname && u.hostname !== "localhost") return null;
      s = decodeURIComponent(u.pathname);
      if (process.platform === "win32" && /^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
    } catch { return null; }
  } else {
    s = s.split(/[?#]/)[0]!;
    try { s = decodeURIComponent(s); } catch { /* keep literal */ }
  }
  s = s.replace(/:\d+(?:[:\-]\d+)*$/, "").replace(/[.,;:'")]+$/, "");
  return s || null;
}

export function extractCandidates(text: string): { raw: string; normalized: string }[] {
  const clean = stripCodeFences(text);
  const found: { raw: string; normalized: string }[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const normalized = normalizeCandidate(raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    found.push({ raw, normalized });
  };

  for (const m of clean.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+(?:\s+[^)"]+)?)(?:\s+"[^"]*")?\)/g)) add(m[1]!);
  for (const m of clean.matchAll(/`([^`\n]{2,300})`/g)) {
    const inner = m[1]!.trim();
    if (!/\s{2,}/.test(inner) && /\.(?:md|markdown|mdx|txt|rst|adoc|org)(?:[:#][^\s]*)?$/i.test(inner)) add(inner);
  }
  for (const m of clean.matchAll(/(?:^|[\s(])((?:~\/|\/)[^\s"'`()<>]+?\.(?:md|markdown|mdx|txt|rst|adoc|org))(?:[:#][^\s"'`()<>]*)?(?=[\s.,;:'")]|$)/gi)) add(m[1]!);
  return found;
}

export function extractHeadings(text: string, max = 6): string[] {
  const out: string[] = [];
  for (const line of stripCodeFences(text).split("\n")) {
    const m = /^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      const h = m[1]!.replace(/[*_`~]/g, "").trim();
      if (h) out.push(h.slice(0, 80));
      if (out.length >= max) break;
    }
  }
  return out;
}

export function htmlIconHrefs(html: string): string[] {
  const out: string[] = [];
  const tags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const relVal = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "").toLowerCase();
    if (!/\bicon\b/.test(relVal)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const raw = (href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim();
    // `//host` or `\\host`, with either slash, is another computer: a share on Windows.
    if (!raw || /^(?:https?:|data:|[\\/]{2})/i.test(raw)) continue;
    const clean = raw.split(/[?#]/)[0]?.trim();
    if (clean) out.push(clean);
  }
  return out;
}
