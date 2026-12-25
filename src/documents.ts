// Linked-document discovery, local authorization, safe file reading, and thread-bound document registry.
// Enforced strictly on the connector so the cloud brain never sends paths and can only read prose documents
// that a visible thread actually linked (or wrote as its plan), redacted before leaving the computer.
import { createHash } from "node:crypto";
import { closeSync, constants as fsConst, existsSync, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { readdir } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { DocSummary, DocumentText } from "./contract.ts";
import type { Agent, DocumentAccess } from "./policy.ts";
import { privacyRefusal, protectedFolder } from "./privacy.ts";
import { redactText } from "./redact.ts";

/** Maximum bytes read from any linked document (200 KB). */
export const MAX_DOC_BYTES = 200 * 1024;
/** Prose extensions eligible to be served as linked documents. */
export const PROSE_EXTS = new Set([".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".org"]);
/** Segments blocked everywhere, even inside visible projects or agent roots. */
const FORBIDDEN_SEGMENTS = new Set([
  ".git", ".jj", ".hg", ".svn",
  ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".npm", ".netrc",
  ".config", "node_modules",
]);
/** Of those, the ones blocked only below a document's allowed root, which may itself sit in one. */
const BELOW_ROOT_ONLY = new Set([".config", "node_modules"]);
/** Dot-directories allowed inside a project root because coding agents place worktrees/plans there. */
const ALLOWED_PROJECT_DOT_DIRS = new Set([".codex", ".cursor", ".claude", ".github"]);
/** Basenames blocked regardless of extension (hidden files, common secret filenames). */
const FORBIDDEN_BASENAMES = [
  /^\./,
  /(?:^|[._-])(secret|secrets|credentials|private[_-]?key|id_rsa|id_ed25519)(?:[._-]|$)/i,
  /^env(?:\.|$)/i,
];
/** Maximum documents indexed per thread report, and maximum threads retained in the registry. */
const MAX_DOCS_PER_THREAD = 10;
const MAX_REGISTRY_ENTRIES = 2000;
/** Folders a search by name stays out of: what tools install or build, never what a thread wrote. */
const BUILT_SEGMENTS = new Set(["node_modules", "target", "dist", "build", "out", "vendor", "venv", "__pycache__", "coverage"]);
/** Most folders one search by name looks in, and how deep below a root. */
const MAX_SEARCHED = 3000;
const MAX_DEPTH = 8;
/** What a spoken name for a file has around the name itself ("the mechanics file"). */
const FILLER = new Set(["the", "a", "an", "my", "its", "that", "this", "file", "files", "doc", "docs", "document", "documents", "markdown", "text", "in", "from", "for", "of", "md", "mdx", "txt", "rst", "adoc", "org"]);
/** A Windows network share or device path, or a POSIX `//host` path, whichever slashes it's written with. */
const NETWORK_PATH = /^[\\/]{2}/;

/** Whether `path` names a Windows device there (`CON.md`, `docs/COM1.md`, `NUL.txt`): opening one opens the device. */
export const windowsDevice = (path: string, platform = process.platform) =>
  platform === "win32" && /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(basename(path));

export type ThreadDocContext = {
  agent: Agent;
  /** The thread's working directory or worktree path. */
  cwd?: string | null;
  /** The project's root folder (when different from a worktree cwd). */
  projectRoot?: string | null;
  /** Agent-specific session folder (Copilot session-state/<id>, Gemini tmp/<project>). */
  sessionDir?: string | null;
  /** Review wait / prompt texts that explicitly point to a document for review. */
  waitTexts?: string[];
  /** Extra file paths written by the agent during the latest turn (e.g. Claude Write tool). */
  extraPaths?: string[];
  /** True when `cwd` is a worktree of a project already verified visible by the adapter. */
  worktreeTrusted?: boolean;
};

export type DiscoveredDoc = DocSummary & {
  /** Internal canonical path; never serialized over the wire. */
  canonicalPath: string;
  allowedRoot: string;
};

const expandTilde = (p: string, home = homedir()) =>
  p === "~" ? home : p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\")) ? join(home, p.slice(2)) : p;

export function safeReal(p: string, home = homedir()): string | null {
  try { return realpathSync(resolve(expandTilde(p, home))); } catch { return null; }
}

function isInside(target: string, root: string, platform = process.platform): boolean {
  const norm = (s: string) => (platform === "win32" ? s.toLowerCase() : s);
  const rel = relative(norm(root), norm(target));
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

/** Allowlisted coding-agent document roots outside project folders (active only when policy.documents === "all"). */
export function agentDocRoots(ctx: ThreadDocContext, env: NodeJS.ProcessEnv = process.env, home = homedir(), real = true): string[] {
  const roots: string[] = [];
  const t3Home = env.T3_HOME || join(home, ".t3");
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const geminiDir = join(env.GEMINI_CLI_HOME || home, ".gemini");
  const cursorDir = env.CURSOR_CONFIG_DIR || join(home, ".cursor");

  switch (ctx.agent) {
    case "t3":
      roots.push(join(t3Home, "userdata", "providers"));
      roots.push(join(t3Home, "scratch"));
      roots.push(join(claudeDir, "plans"));
      break;
    case "claude":
      roots.push(join(claudeDir, "plans"));
      break;
    case "gemini":
      if (ctx.sessionDir) roots.push(join(ctx.sessionDir, "plans"));
      roots.push(join(geminiDir, "tmp"));
      break;
    case "copilot":
    case "antigravity":
      if (ctx.sessionDir) roots.push(ctx.sessionDir);
      break;
    case "cursor":
      roots.push(join(cursorDir, "plans"));
      break;
    case "codex":
    case "vscode":
    case "opencode":
    case "pi":
      break;
  }
  if (!real) return roots.map((r) => resolve(expandTilde(r, home)));
  return roots.map((r) => safeReal(r, home)).filter((p): p is string => p !== null);
}

/** Strips fenced code blocks so example links inside ```markdown snippets aren't treated as linked documents. */
export function stripCodeFences(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence: string | null = null;
  for (const line of lines) {
    const m = /^\s*(```|~~~)/.exec(line);
    if (m) {
      if (!inFence) inFence = m[1]!;
      else if (line.trimStart().startsWith(inFence)) inFence = null;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join("\n");
}

/** Normalizes a raw file reference: decodes file:// URLs, strips #fragment and :line, ignores web/custom schemes. */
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
  // Each run of digits or of marks is tried from its start alone: a link can be all dots, or all `:1:1`.
  s = s.replace(/(?<!:\d+(?:-\d+)*):\d+(?:[:\-]\d+)*$/, "").replace(/(?<![.,;:'")])[.,;:'")]+$/, "");
  return s || null;
}

/**
 * The targets of `text`'s markdown links, as /(?<!!)\[[^\]]+\]\(([^)\s]+(?:\s+[^)"]+)?)(?:\s+"[^"]*")?\)/g reads them, spaces in
 * one and a title after it included. By hand, as each `[` or `](` with no end would have that pattern read all the text
 * after it again. A link that fails leaves how far it was read: one after it that comes to the same place fails there too.
 */
function linkTargets(text: string): string[] {
  const out: string[] = [];
  // Every `[` before a `]` leads to the same `](`, so the first stands for them all.
  const label = /(?<!!)\[[^\]]+\]?(\(?)/g, word = /[^)\s]*/y, stop = /[)"]/g;
  let wordEnd = -1; // of the last word that ended in a space, or in nothing
  let stopAt = -1; // the first `)` or `"` after that space
  let badTitle = -1; // a `"` that opens no title
  for (let m = label.exec(text); m; m = label.exec(text)) {
    const at = label.lastIndex;
    if (!m[1] || at < wordEnd) continue;
    word.lastIndex = at;
    word.test(text);
    const end = word.lastIndex;
    if (end === at) continue;
    if (text[end] === ")") { out.push(text.slice(at, end)); label.lastIndex = end + 1; continue; }
    wordEnd = end;
    if (stopAt <= end) {
      stop.lastIndex = end + 1;
      const next = stop.exec(text);
      if (!next) break; // no link after this one ends either
      stopAt = next.index;
    }
    if (text[stopAt] === ")") {
      if (stopAt > end + 1) { out.push(text.slice(at, stopAt)); label.lastIndex = stopAt + 1; }
    } else if (stopAt !== badTitle) {
      const close = /\s/.test(text[stopAt - 1]!) ? text.indexOf('"', stopAt + 1) : -1;
      if (close < 0 || text[close + 1] !== ")") { badTitle = stopAt; continue; }
      out.push(text.slice(at, stopAt > end + 2 ? stopAt - 1 : end));
      label.lastIndex = close + 2;
    }
  }
  return out;
}

/** Extracts candidate file references from reply prose (markdown links, backtick prose paths, bare abs/tilde prose paths). */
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

  for (const target of linkTargets(clean)) add(target);
  for (const m of clean.matchAll(/`([^`\n]{2,300})`/g)) {
    const inner = m[1]!.trim();
    if (!/\s{2,}/.test(inner) && /\.(?:md|markdown|mdx|txt|rst|adoc|org)(?:[:#][^\s]*)?$/i.test(inner)) add(inner);
  }
  for (const m of clean.matchAll(/(?:^|[\s(])((?:~\/|\/)[^\s"'`()<>]+?\.(?:md|markdown|mdx|txt|rst|adoc|org))(?:[:#][^\s"'`()<>]*)?(?=[\s.,;:'")]|$)/gi)) add(m[1]!);
  return found;
}

/** The words of a file's name or path, or of what someone calls it: "docs/GAME_Mechanics.md" says "game", "mechanics". */
const nameWords = (s: string) => s.normalize("NFKC").replace(/([a-z])(?=[A-Z][a-z])/g, "$1 ").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && !FILLER.has(w));

/** How well `query` ("the mechanics file") names the file at `path`: 2 its whole name, 1 part of it, 0 not at all. */
export function namesFile(query: string, path: string): 0 | 1 | 2 {
  const said = nameWords(query);
  if (!said.length) return 0;
  const file = nameWords(basename(path));
  if (said.join("") === file.join("")) return 2;
  const has = (words: string[], w: string) => words.some((x) => x === w || (w.length > 3 && x.startsWith(w)) || (x.length > 3 && w.startsWith(x)));
  // Its folders tell two files apart ("the readme in connector"), but never name one by themselves.
  return said.some((w) => has(file, w)) && said.every((w) => has(nameWords(path), w)) ? 1 : 0;
}

/** Every prose file below `root`, the nearest first. No link is followed, and hidden, installed and built folders are left out. */
async function proseFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  let level = [root];
  for (let depth = 0, seen = 0; level.length && depth <= MAX_DEPTH; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (++seen > MAX_SEARCHED) return found;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (e.name.startsWith(".")) continue;
        if (e.isDirectory()) { if (!BUILT_SEGMENTS.has(e.name.toLowerCase())) next.push(join(dir, e.name)); }
        else if (e.isFile() && PROSE_EXTS.has(extname(e.name).toLowerCase())) found.push(join(dir, e.name));
      }
    }
    level = next;
  }
  return found;
}

/**
 * The repository a path a reply gave is in, below the home folder: a thread in no project, or one that made a repository
 * of its own, writes there (24 December: "Wanderwall", made by a thread whose own folder was empty). Null for a path in
 * none, in a hidden folder (`~/.password-store`), reached through a link out of the home folder, or closed by macOS.
 */
async function repositoryOf(path: string, home: string, privacyCheck: (dir: string) => Promise<string | null>): Promise<{ root: string; path: string } | null> {
  const plainHome = resolve(home);
  if (NETWORK_PATH.test(path) || !isInside(path, plainHome) || (await privacyCheck(dirname(path))) || !linksStayInside(path, [plainHome])) return null;
  const real = safeReal(path, home), realHome = safeReal(home, home);
  if (!real || !realHome || !isInside(real, realHome) || (await privacyCheck(dirname(real)))) return null;
  for (let dir = real; dir !== realHome && isInside(dir, realHome); dir = dirname(dir)) {
    if (!existsSync(join(dir, ".git")) && !existsSync(join(dir, ".jj"))) continue;
    return relative(realHome, dir).split(sep).some((s) => s.startsWith(".")) ? null : { root: dir, path: real };
  }
  return null;
}

/**
 * Whether a symlink's target climbs (`..`) after going down into a folder (`sub/../x`): that folder may be a link itself,
 * so the filesystem climbs out of wherever it points, not to the folder the target reads as. A leading run of `..`
 * climbs from the link's own folder, which the walk has already read.
 */
const climbsAfterDescending = (link: string) => {
  const segs = link.split(/[\\/]/).filter((s) => s && s !== ".");
  const first = segs.findIndex((s) => s !== "..");
  return first >= 0 && segs.includes("..", first);
};

/**
 * Whether `path`'s symlinks below the root it's in, followed one by one (each read, not resolved), stay out of network
 * paths and inside `roots`: realpath would otherwise follow one committed in a project to `\\host\share` or an
 * automounted `/net/host` before containment is checked. Missing components are common in icon searches.
 * Stop at the missing name without a second, throwing lookup through realpath.
 */
export function linksStayInside(path: string, roots: string[]): boolean {
  let at = path;
  for (let hops = 0; hops <= 40; hops++) {
    if (NETWORK_PATH.test(at)) return false;
    const root = roots.find((r) => isInside(at, r));
    if (!root) return false;
    let cur = root;
    const rest = relative(root, at).split(sep).filter(Boolean);
    let link: string | null = null;
    while (rest.length && !link) {
      const next = join(cur, rest.shift()!);
      let isLink: boolean;
      try {
        const stat = lstatSync(next, { throwIfNoEntry: false });
        if (!stat) return false;
        isLink = stat.isSymbolicLink();
      } catch { return false; }
      if (!isLink) { cur = next; continue; }
      try { link = readlinkSync(next).replace(/^\\\\\?\\(?=[A-Za-z]:)/, ""); } catch { return false; }
    }
    if (link === null) return true;
    if (NETWORK_PATH.test(link) || climbsAfterDescending(link)) return false;
    at = join(resolve(cur, link), ...rest);
  }
  return false;
}

/** Whether `dir` is still a folder at that real path, not a symlink or a file, with no symlink above it either. */
function isRealDir(dir: string): boolean {
  try { return lstatSync(dir).isDirectory() && realpathSync(dir) === dir; } catch { return false; }
}

function checkPathSafety(canonical: string, allowedRoot: string): { ok: true } | { ok: false; reason: string } {
  const base = basename(canonical);
  const ext = extname(base).toLowerCase();
  if (!PROSE_EXTS.has(ext)) return { ok: false, reason: `not_prose_ext:${ext || "none"}` };
  for (const re of FORBIDDEN_BASENAMES) if (re.test(base)) return { ok: false, reason: `forbidden_basename:${base}` };
  if (!isInside(canonical, allowedRoot)) return { ok: false, reason: "outside_allowed_root" };
  // Anywhere in the path, but .config and node_modules only below the allowed root: a project checked out under a
  // node_modules folder, or CLAUDE_CONFIG_DIR in ~/.config, is still read; one made visible inside ~/.ssh isn't.
  // In any case: a case-insensitive volume (macOS, Windows) opens ~/.ssh as ~/.SSH.
  for (const seg of canonical.split(sep).filter(Boolean)) {
    const lower = seg.toLowerCase();
    if (FORBIDDEN_SEGMENTS.has(lower) && !BELOW_ROOT_ONLY.has(lower)) return { ok: false, reason: `forbidden_segment:${seg}` };
  }
  const rel = relative(allowedRoot, canonical);
  for (const seg of rel.split(sep).filter(Boolean)) {
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) return { ok: false, reason: `forbidden_segment:${seg}` };
  }
  for (const seg of dirname(rel).split(sep).filter((s) => s && s !== ".")) {
    if (seg.startsWith(".") && !ALLOWED_PROJECT_DOT_DIRS.has(seg)) return { ok: false, reason: `hidden_dir:${seg}` };
  }
  return { ok: true };
}

/**
 * Reads a regular UTF-8 text file safely without blocking on FIFOs/devices or following a post-check symlink swap.
 */
export function safeReadTextFile(canonicalPath: string, maxBytes = MAX_DOC_BYTES): { ok: true; text: string; bytes: number } | { ok: false; reason: string } {
  let fd: number | null = null;
  try {
    const lst = lstatSync(canonicalPath);
    if (!lst.isFile()) return { ok: false, reason: `not_regular_file:${lst.isFIFO() ? "fifo" : lst.isSymbolicLink() ? "symlink" : lst.isDirectory() ? "dir" : "other"}` };
    if (lst.size > maxBytes) return { ok: false, reason: `too_large:${lst.size}` };

    const flags = fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0) | (fsConst.O_NONBLOCK ?? 0);
    fd = openSync(canonicalPath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { ok: false, reason: "fstat_not_regular_file" };
    if (fst.size > maxBytes) return { ok: false, reason: `too_large:${fst.size}` };
    // O_NOFOLLOW guards only the last name: a folder above swapped for a link between the check and the open would
    // open another file. What's open must still be the file at the checked path, with no link on the way.
    const now = statSync(canonicalPath);
    if (realpathSync(canonicalPath) !== canonicalPath || now.dev !== fst.dev || now.ino !== fst.ino) return { ok: false, reason: "path_changed" };

    const buf = Buffer.alloc(Math.min(fst.size + 1, maxBytes + 1));
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: `too_large_read:${total}` };
    const slice = buf.subarray(0, total);
    if (slice.subarray(0, Math.min(slice.length, 8192)).includes(0)) return { ok: false, reason: "binary_nul_byte" };
    return { ok: true, text: slice.toString("utf8"), bytes: total };
  } catch (e: any) {
    return { ok: false, reason: `io_error:${e?.code ?? e?.message ?? String(e)}` };
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

export function extractHeadings(text: string, max = 6): string[] {
  const out: string[] = [];
  for (const line of stripCodeFences(text).split("\n")) {
    // The marks after a heading come off one kind at a time: one pattern for them all tries every split of its spaces.
    const m = /^\s{0,3}#{1,3}\s+(\S[^]*)$/.exec(line);
    const title = m && (m[1]!.trimEnd().replace(/(?<!#)#+$/, "").trimEnd() || "#");
    if (title && /^.+$/.test(title)) {
      const h = title.replace(/[*_`~]/g, "").trim();
      if (h) out.push(h.slice(0, 80));
      if (out.length >= max) break;
    }
  }
  return out;
}

export const docIdFor = (threadId: string, canonicalPath: string) =>
  createHash("sha256").update(`${threadId}\0${canonicalPath}`).digest("hex").slice(0, 16);

export const contentHashOf = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

export const toSummary = ({ canonicalPath: _, allowedRoot: __, ...summary }: DiscoveredDoc): DocSummary => summary;

/**
 * Discovers, authorizes, inspects, and scores prose documents for one thread's reply: those it links, in the thread's
 * own folders or another repository the policy lets 10 & 2 see. With `query`, the ones that name says, best first, among
 * those `replyText` (the thread's replies, newest first) links and every prose file in the same folders and repositories.
 * Returns internal DiscoveredDoc entries (which the caller registers and strips to DocSummary before sending).
 */
export async function discoverDocuments(opts: {
  threadId: string;
  replyText: string;
  ctx: ThreadDocContext;
  access: DocumentAccess;
  visibleProject: (folder: string | null | undefined) => boolean;
  privacyCheck?: (dir: string) => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  home?: string;
  query?: string;
  /**
   * Where a repository of its own, outside the thread's folders, may be looked for: the policy's `projects`. A path not
   * already inside one of these as written is never touched. Absent: nowhere.
   */
  repositories?: string[] | "*";
}): Promise<DiscoveredDoc[]> {
  const { threadId, replyText, ctx, access, visibleProject, privacyCheck = (d) => privacyRefusal(d), env = process.env, home = homedir(), query, repositories = [] } = opts;
  if (access === "off") return [];

  const projectRoots: string[] = [];
  // Each root as written too (before symlinks resolve: /var against /private/var on macOS), so a linked path is
  // checked against the roots before anything touches it.
  const plainRoots: string[] = [];
  const realHome = safeReal(home, home) ?? resolve(home);
  /** The folder, real, when it's taken as a project root; null when it's refused. */
  const addProjectRoot = (dir: string | null | undefined, trusted = false): string | null => {
    if (!dir) return null;
    if (!trusted && !visibleProject(dir)) return null;
    const r = safeReal(dir, home);
    // A session run in the home folder (or a dotfiles repo there) would open the whole of it, or more.
    if (!r || isInside(realHome, r) || parse(r).root === r) return null;
    if (!projectRoots.includes(r)) { projectRoots.push(r); plainRoots.push(resolve(expandTilde(dir, home))); }
    return r;
  };
  const cwdRoot = addProjectRoot(ctx.cwd, ctx.worktreeTrusted === true);
  const projectRoot = addProjectRoot(ctx.projectRoot, false);
  const agentRoots = access === "all" ? agentDocRoots(ctx, env, home) : [];
  if (access === "all") plainRoots.push(...agentDocRoots(ctx, env, home, false));
  const allRoots = [...projectRoots, ...agentRoots, ...plainRoots];
  /** A path outside every root, once its repository is taken as one (`addProjectRoot` still decides): its real path. */
  const inRepository = async (path: string): Promise<string | null> => {
    if (repositories !== "*" && !repositories.some((r) => isInside(path, r))) return null;
    // An agent's link never makes macOS ask for a folder none of the thread's own are in.
    const closed = protectedFolder(path, home);
    if (closed && !plainRoots.some((r) => isInside(r, closed.root))) return null;
    const repo = await repositoryOf(path, home, privacyCheck);
    const root = repo && addProjectRoot(repo.root);
    if (!root) return null;
    if (!allRoots.includes(root)) allRoots.push(root);
    return repo.path;
  };

  // Relative links are read from a folder taken as a project root, never from a refused one (the home folder).
  const baseDir = cwdRoot ?? projectRoot;
  const waitNormalized = new Set<string>();
  const candidates: { normalized: string; fromWait: boolean; implicit: boolean }[] = [];
  const seenNorm = new Set<string>();
  const push = (normalized: string, fromWait: boolean, implicit: boolean) => {
    if (seenNorm.has(normalized)) return;
    seenNorm.add(normalized);
    candidates.push({ normalized, fromWait, implicit });
  };

  for (const wt of ctx.waitTexts ?? []) {
    for (const c of extractCandidates(wt)) { waitNormalized.add(c.normalized); push(c.normalized, true, false); }
  }
  for (const c of extractCandidates(replyText)) push(c.normalized, waitNormalized.has(c.normalized), false);
  for (const p of ctx.extraPaths ?? []) {
    const n = normalizeCandidate(p);
    if (n) push(n, false, true);
  }
  if (access === "all" && ctx.agent === "copilot" && ctx.sessionDir) {
    const implicitPlan = join(ctx.sessionDir, "plan.md");
    if (existsSync(implicitPlan)) push(implicitPlan, false, true);
  }

  if (query !== undefined) {
    // The folders the replies speak of, their files' included ("It's in `~/projects/wanderwall`"), are the thread's too.
    const spoken = [...replyText.matchAll(/`((?:~|\/|[A-Za-z]:)[^`\n]{1,300})`/g)].map((m) => normalizeCandidate(m[1]!)).filter((p) => p !== null);
    for (const p of new Set([...candidates.map((c) => c.normalized), ...spoken])) {
      const path = expandTilde(p, home);
      if (isAbsolute(path) && !NETWORK_PATH.test(path) && !allRoots.some((r) => isInside(resolve(path), r))) await inRepository(resolve(path));
    }
    for (const root of projectRoots) if (!(await privacyCheck(root))) for (const f of await proseFiles(root)) push(f, false, false);
    const named = candidates.map((c) => {
      const root = projectRoots.find((r) => isInside(c.normalized, r));
      return { c, fit: namesFile(query, root ? join(basename(root), relative(root, c.normalized)) : c.normalized) };
    });
    const best = Math.max(...named.map((n) => n.fit), 0);
    candidates.splice(0, Infinity, ...(best ? named.filter((n) => n.fit === best).map((n) => n.c) : []));
  }

  const accepted: (DiscoveredDoc & { _fromWait: boolean; _implicit: boolean })[] = [];
  const seenCanonical = new Set<string>();

  for (const cand of candidates) {
    if (accepted.length >= MAX_DOCS_PER_THREAD) break;
    const expanded = expandTilde(cand.normalized, home);
    // A network or device path (`\\host\share`, `//host/share`, `\\?\…`) is never touched: opening one can reach
    // another computer (on Windows, handing it the user's sign-in) or hang on an automount.
    if (NETWORK_PATH.test(expanded)) continue;
    let resolved = isAbsolute(expanded) ? resolve(expanded) : baseDir ? resolve(baseDir, expanded) : null;
    if (!resolved || !PROSE_EXTS.has(extname(resolved).toLowerCase()) || windowsDevice(resolved)) continue;
    // Outside the allowed roots, only a repository below the home folder is looked for; nothing else is touched.
    if (NETWORK_PATH.test(resolved)) continue;
    const at = resolved;
    if (!allRoots.some((r) => isInside(at, r))) resolved = await inRepository(at);
    if (!resolved) continue;
    // Said by name, two files of one name are told apart by their folder, or the nearest is meant.
    if (query !== undefined && accepted.some((d) => d.name.toLowerCase() === basename(at).toLowerCase())) continue;

    // On macOS, avoid touching a TCC-protected folder until privacyRefusal approves it.
    if (await privacyCheck(dirname(resolved))) continue;
    if (!linksStayInside(resolved, allRoots)) continue;

    const canonical = safeReal(resolved, home);
    if (!canonical || seenCanonical.has(canonical)) continue;
    if (await privacyCheck(dirname(canonical))) continue;

    const allowedRoot = projectRoots.find((r) => isInside(canonical, r)) ?? agentRoots.find((r) => isInside(canonical, r));
    if (!allowedRoot) continue;
    if (!checkPathSafety(canonical, allowedRoot).ok) continue;

    const read = safeReadTextFile(canonical);
    if (!read.ok) continue;
    const redacted = redactText(read.text);
    const words = redacted.trim().split(/\s+/).filter(Boolean).length;
    if (words < 20) continue;

    seenCanonical.add(canonical);
    accepted.push({
      id: docIdFor(threadId, canonical),
      name: basename(canonical),
      chars: redacted.length,
      words,
      minutes: Math.max(1, Math.round(words / 150)),
      headings: extractHeadings(redacted),
      contentHash: contentHashOf(redacted),
      reason: cand.fromWait ? "review_wait" : cand.implicit ? "session_plan" : "secondary_link",
      offer: "secondary",
      canonicalPath: canonical,
      allowedRoot,
      _fromWait: cand.fromWait,
      _implicit: cand.implicit,
    });
  }

  const hasWaitPrimary = accepted.some((d) => d._fromWait);
  return accepted.map(({ _fromWait, _implicit, ...d }) => ({
    ...d,
    reason: _fromWait ? "review_wait" : !hasWaitPrimary && accepted.length === 1 ? (_implicit ? "session_plan" : "primary_link") : _implicit ? "session_plan" : "secondary_link",
    offer: _fromWait || (!hasWaitPrimary && accepted.length === 1) ? "primary" : "secondary",
  }));
}

/**
 * In-memory registry mapping `(threadId, docId)` -> `{ canonicalPath, allowedRoot }`.
 * Re-verifies realpath, containment, macOS privacy, and O_NOFOLLOW at read time to defeat TOCTOU swaps.
 */
export class DocumentRegistry {
  private readonly entries = new Map<string, { threadId: string; canonicalPath: string; allowedRoot: string }>();
  private readonly privacyCheck: (dir: string) => Promise<string | null>;

  constructor(privacyCheck: (dir: string) => Promise<string | null> = (d) => privacyRefusal(d)) {
    this.privacyCheck = privacyCheck;
  }

  register(threadId: string, docs: DiscoveredDoc[]): void {
    for (const d of docs) {
      const key = `${threadId}\0${d.id}`;
      this.entries.delete(key);
      this.entries.set(key, { threadId, canonicalPath: d.canonicalPath, allowedRoot: d.allowedRoot });
    }
    while (this.entries.size > MAX_REGISTRY_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  has(threadId: string, docId: string): boolean {
    return this.entries.has(`${threadId}\0${docId}`);
  }

  async read(threadId: string, docId: string, access: DocumentAccess): Promise<DocumentText> {
    if (access === "off") throw new Error("Document reading is turned off on this computer.");
    if (!/^[0-9a-f]{16}$/.test(docId)) throw new Error("That document id isn't valid.");
    const entry = this.entries.get(`${threadId}\0${docId}`);
    if (!entry) throw new Error("That document isn't linked to this thread.");
    // The root is walked down from as it was: one since removed, or swapped for a symlink (to a network path), isn't.
    if (!isRealDir(entry.allowedRoot)) throw new Error("That document is no longer inside an allowed folder.");

    const closed = await this.privacyCheck(dirname(entry.canonicalPath));
    if (closed) throw new Error(closed);
    const currentReal = linksStayInside(entry.canonicalPath, [entry.allowedRoot]) ? safeReal(entry.canonicalPath) : null;
    if (!currentReal || !isInside(currentReal, entry.allowedRoot)) {
      throw new Error("That document is no longer inside an allowed folder.");
    }
    const closedReal = await this.privacyCheck(dirname(currentReal));
    if (closedReal) throw new Error(closedReal);
    const safety = checkPathSafety(currentReal, entry.allowedRoot);
    if (!safety.ok) throw new Error("That document can't be read.");

    const read = safeReadTextFile(currentReal);
    if (!read.ok) throw new Error("That document couldn't be read.");
    const text = redactText(read.text);
    return { id: docId, name: basename(currentReal), text, contentHash: contentHashOf(text) };
  }
}
