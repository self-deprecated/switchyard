// A project's icon: what the work system itself shows for it (T3 Code's picture, emoji or monogram), else discovered
// from its repository root, matching T3 Code's layout: t3.json override, HTML <link rel="icon">, then standard
// favicon/app-icon candidate paths. Only small verified raster images (PNG, WebP, JPEG, or a PNG/BMP
// frame extracted from an ICO) leave the machine, as a data URI keyed by content hash.
import { createHash } from "node:crypto";
import { lstatSync, opendirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { linksStayInside } from "./documents.ts";

/** Largest raw icon payload sent over the connector link (32 KB raw ≈ 43 KB base64). */
export const MAX_ICON_BYTES = 32 * 1024;
/** Largest candidate file read from disk before deciding whether a frame fits (e.g. a multi-size .ico). */
const MAX_READ_BYTES = 512 * 1024;
/** Largest HTML or t3.json file read while scanning for icon paths. */
const MAX_TEXT_BYTES = 128 * 1024;
/** How long a project root's discovered icon (or absence) stays cached before re-checking disk. */
const CACHE_MS = 5 * 60_000;

function realpath(path: string): string {
  if (process.platform === "linux") return realpathSync.native(path);
  if (process.platform === "win32") {
    // Let Windows confirm a plain path in one call. Keep the usual spelling and link
    // resolution on mapped drives, aliases and filesystems without final paths by handle.
    try { if (realpathSync.native(path) === path) return path; } catch { /* use Node's walk */ }
  }
  return realpathSync(path);
}

const HTML_SOURCES = [
  "index.html",
  "src/index.html",
  "public/index.html",
  "app/index.html",
  "web/index.html",
  "apps/web/index.html",
  "site/index.html",
  "client/index.html",
] as const;

/** Common favicon and app-icon paths, matching T3 Code's FAVICON_CANDIDATES plus standard site/app layouts. */
export const FAVICON_CANDIDATES = [
  "favicon.png",
  "favicon.ico",
  "favicon.webp",
  "apple-touch-icon.png",
  "public/favicon.png",
  "public/favicon.ico",
  "public/favicon.webp",
  "public/apple-touch-icon.png",
  "public/icon.png",
  "public/assets/favicon.png",
  "public/assets/favicon.ico",
  "public/assets/apple-touch-icon.png",
  "app/favicon.ico",
  "app/icon.png",
  "app/apple-icon.png",
  "src/app/favicon.ico",
  "src/app/icon.png",
  "src/app/apple-icon.png",
  "src/favicon.ico",
  "src/favicon.png",
  "src/assets/favicon.png",
  "src/assets/icon.png",
  "static/favicon.png",
  "static/favicon.ico",
  "static/icon.png",
  "assets/favicon.png",
  "assets/favicon.ico",
  "assets/icon.png",
  "apps/web/public/favicon.png",
  "apps/web/public/favicon.ico",
  "apps/web/public/apple-touch-icon.png",
  "apps/web/src/app/favicon.ico",
  "apps/web/src/app/icon.png",
  "web/public/favicon.png",
  "web/public/favicon.ico",
  "web/favicon.ico",
  "site/public/favicon.png",
  "site/public/favicon.ico",
  "site/public/assets/favicon.png",
  "site/public/assets/apple-touch-icon.png",
] as const;

export type DiscoveredIcon = {
  /** 12-char hex sha256 of the data URI, used to deduplicate icons across items. */
  key: string;
  /** Verified `data:image/(png|jpeg|webp);base64,...` URI, or `text:` and an emoji or monogram. */
  dataUri: string;
};

/** What a work system shows for a project: an image file's path, or `text:` and an emoji or monogram. */
export type IconPick = string;
const TEXT = "text:";

/** An emoji or a monogram of one or two characters as a pick, or null when it's neither. */
export function textPick(raw: unknown): IconPick | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > 32 || /[\p{Cc}\s]/u.test(text)) return null;
  return [...new Intl.Segmenter().segment(text)].length <= 2 ? TEXT + text : null;
}

function iconOf(dataUri: string): DiscoveredIcon {
  return { key: createHash("sha256").update(dataUri).digest("hex").slice(0, 12), dataUri };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPng(buf: Buffer): boolean {
  return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIG);
}

function isJpeg(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function isWebp(buf: Buffer): boolean {
  return buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
}

function isIco(buf: Buffer): boolean {
  return buf.length >= 22 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1 && buf.readUInt16LE(4) >= 1;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crcBuf]);
}

/** Encodes a 32-bit BGRA bottom-up DIB (an ICO's classic uncompressed frame) as a standard RGBA PNG. */
function dib32ToPng(dib: Buffer, width: number, height: number): Buffer | null {
  if (width <= 0 || height <= 0 || width > 256 || height > 256) return null;
  if (dib.length < 40) return null;
  const headerSize = dib.readUInt32LE(0);
  const bpp = dib.readUInt16LE(14);
  const compression = dib.readUInt32LE(16);
  if (headerSize < 40 || bpp !== 32 || (compression !== 0 && compression !== 3)) return null;
  const pixelBytes = width * height * 4;
  if (dib.length < headerSize + pixelBytes) return null;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  let hasAlpha = false;
  for (let y = 0; y < height; y++) {
    const srcRow = headerSize + (height - 1 - y) * width * 4;
    const dstRow = y * (width * 4 + 1);
    raw[dstRow] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + 1 + x * 4;
      const a = dib[s + 3]!;
      if (a !== 0) hasAlpha = true;
      raw[d] = dib[s + 2]!;
      raw[d + 1] = dib[s + 1]!;
      raw[d + 2] = dib[s]!;
      raw[d + 3] = a;
    }
  }
  if (!hasAlpha) {
    for (let y = 0; y < height; y++) {
      const dstRow = y * (width * 4 + 1);
      for (let x = 0; x < width; x++) raw[dstRow + 1 + x * 4 + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const compressed = deflateSync(raw);
  return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("IDAT", compressed), pngChunk("IEND", Buffer.alloc(0))]);
}

/** Extracts the largest fitting PNG (or 32-bit BMP converted to PNG) frame from an ICO buffer. */
export function extractIcoPng(buf: Buffer, maxBytes = MAX_ICON_BYTES): Buffer | null {
  if (!isIco(buf)) return null;
  const count = Math.min(buf.readUInt16LE(4), 32);
  type Entry = { w: number; h: number; size: number; offset: number };
  const entries: Entry[] = [];
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 16;
    if (at + 16 > buf.length) break;
    const w = buf[at]! || 256;
    const h = buf[at + 1]! || 256;
    const size = buf.readUInt32LE(at + 8);
    const offset = buf.readUInt32LE(at + 12);
    if (size > 0 && offset >= 6 + count * 16 && offset + size <= buf.length) entries.push({ w, h, size, offset });
  }
  // Prefer crisp 48..128px frames first, then largest remaining.
  entries.sort((a, b) => {
    const score = (e: Entry) => (e.w >= 48 && e.w <= 128 ? 1000 + e.w : e.w);
    return score(b) - score(a);
  });
  for (const e of entries) {
    const slice = buf.subarray(e.offset, e.offset + e.size);
    if (isPng(slice) && slice.length <= maxBytes) return Buffer.from(slice);
  }
  for (const e of entries) {
    const slice = buf.subarray(e.offset, e.offset + e.size);
    const png = dib32ToPng(slice, e.w, e.h);
    if (png && png.length <= maxBytes) return png;
  }
  return null;
}

/** Validates raw bytes as a supported raster image (converting ICO to PNG) and returns a data URI if within budget. */
export function toIconDataUri(buf: Buffer, maxBytes = MAX_ICON_BYTES): string | null {
  if (isIco(buf)) {
    const png = extractIcoPng(buf, maxBytes);
    return png ? `data:image/png;base64,${png.toString("base64")}` : null;
  }
  if (buf.length > maxBytes) return null;
  if (isPng(buf)) return `data:image/png;base64,${buf.toString("base64")}`;
  if (isWebp(buf)) return `data:image/webp;base64,${buf.toString("base64")}`;
  if (isJpeg(buf)) return `data:image/jpeg;base64,${buf.toString("base64")}`;
  return null;
}

/**
 * `relOrAbs` as a path under `realRoot`, by its spelling alone, or null: a repository's t3.json or index.html can name
 * `\\host\share\x.png`, and on Windows merely looking at that signs in to the host with the user's account.
 */
export function iconTarget(realRoot: string, relOrAbs: string, p: Pick<typeof import("node:path"), "resolve" | "relative" | "isAbsolute"> = { resolve, relative, isAbsolute }): string | null {
  const full = p.resolve(realRoot, relOrAbs);
  const rel = p.relative(realRoot, full);
  return !rel || rel.startsWith("..") || p.isAbsolute(rel) ? null : full;
}

function inside(realRoot: string, candidatePath: string, maxBytes: number): string | null {
  try {
    // A symlink committed in the project could point at a share too: follow them one by one, as documents are.
    if (!linksStayInside(candidatePath, [realRoot])) return null;
    const real = realpath(candidatePath);
    const rel = relative(realRoot, real);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    const st = statSync(real);
    return st.isFile() && st.size > 0 && st.size <= maxBytes ? real : null;
  } catch {
    return null;
  }
}

function readIconFile(realRoot: string, relOrAbs: string): DiscoveredIcon | null {
  const full = iconTarget(realRoot, relOrAbs);
  if (!full) return null;
  const real = inside(realRoot, full, MAX_READ_BYTES);
  if (!real) return null;
  try {
    const dataUri = toIconDataUri(readFileSync(real));
    return dataUri ? iconOf(dataUri) : null;
  } catch {
    return null;
  }
}

function t3ConfigIconPath(realRoot: string): string | null {
  const cfgPath = inside(realRoot, join(realRoot, "t3.json"), MAX_TEXT_BYTES);
  if (!cfgPath) return null;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    const raw = typeof parsed.iconPath === "string" ? parsed.iconPath : typeof parsed.faviconPath === "string" ? parsed.faviconPath : null;
    const trimmed = raw?.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

/** Extracts `<link rel="...icon..." href="...">` paths from an HTML document. */
export function htmlIconHrefs(html: string): string[] {
  const out: string[] = [];
  // Only up to the last `>`: each `<link` after it would be read to the end for one.
  const tags = html.slice(0, html.lastIndexOf(">") + 1).match(/<link\b[^>]*>/gi) ?? [];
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

function htmlCandidates(realRoot: string, present: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const relHtml of HTML_SOURCES) {
    if (!present(relHtml)) continue;
    const htmlPath = inside(realRoot, join(realRoot, relHtml), MAX_TEXT_BYTES);
    if (!htmlPath) continue;
    try {
      const html = readFileSync(htmlPath, "utf8");
      const htmlDir = dirname(htmlPath);
      for (const href of htmlIconHrefs(html)) {
        if (href.startsWith("/")) {
          const stripped = href.replace(/^\/+/, "");
          out.push(join(htmlDir, "public", stripped), join(realRoot, "public", stripped), join(htmlDir, stripped), join(realRoot, stripped));
        } else {
          out.push(resolve(htmlDir, href));
        }
      }
    } catch { /* ignore unreadable HTML */ }
  }
  return out;
}

// On Windows one batch of directory entries is cheaper than a dozen negative lstat calls.
// Only use a complete batch. A long or unreadable directory still gets the individual probes.
function smallDirectory(root: string): Set<string> | undefined {
  if (process.platform !== "win32") return;
  const limit = 32;
  try {
    const dir = opendirSync(root, { bufferSize: limit });
    try {
      const names = new Set<string>();
      for (let n = 0; n < limit; n++) {
        const entry = dir.readSync();
        if (!entry) return names;
        // All built-in names are ASCII. Leave other case mappings to the filesystem.
        if (/[^\x00-\x7f]/.test(entry.name)) return;
        names.add(entry.name.toLowerCase());
      }
    } finally { dir.closeSync(); }
  } catch { /* a folder can be searchable but not listable */ }
}

/**
 * A project's icon: `pick` when it's text or an image inside the root that can be sent, else the first raster icon
 * found from its repository root, following T3 Code's lookup order.
 */
export function discoverProjectIcon(root: string, pick?: IconPick): DiscoveredIcon | null {
  if (pick?.startsWith(TEXT)) return iconOf(pick);
  let realRoot: string;
  let names: Set<string> | undefined;
  try {
    realRoot = realpath(root);
    if (/^[\\/]{2}/.test(realRoot)) return null;
    names = smallDirectory(realRoot);
    if (!names && !statSync(realRoot).isDirectory()) return null;
  } catch {
    return null;
  }
  if (pick) {
    // T3 gives the path under the root as it's spelled, which a symlink can make another folder than the real one.
    const found = readIconFile(realRoot, relative(resolve(root), resolve(root, pick)));
    if (found) return found;
  }
  // Most roots have no web project. Probe the first component of each built-in path once,
  // without following links. Every hit and every path supplied by a repository still goes
  // through the normal checks, including each hop through a symlink.
  const entries = new Map<string, boolean>();
  const present = (path: string) => {
    const slash = path.indexOf("/");
    const name = slash < 0 ? path : path.slice(0, slash);
    if (names) return names.has(name);
    let found = entries.get(name);
    if (found === undefined) {
      try { found = !!lstatSync(join(realRoot, name), { throwIfNoEntry: false }); }
      catch { found = false; }
      entries.set(name, found);
    }
    return found;
  };
  const fromT3 = present("t3.json") && t3ConfigIconPath(realRoot);
  if (fromT3) {
    const found = readIconFile(realRoot, fromT3);
    if (found) return found;
  }
  for (const candidate of htmlCandidates(realRoot, present)) {
    const found = readIconFile(realRoot, candidate);
    if (found) return found;
  }
  for (const candidate of FAVICON_CANDIDATES) {
    if (!present(candidate)) continue;
    const found = readIconFile(realRoot, candidate);
    if (found) return found;
  }
  return null;
}

/** Per-project-root cache so polling the view doesn't rescan disk every few seconds. */
export class ProjectIcons {
  private readonly cache = new Map<string, { at: number; pick?: IconPick; icon: DiscoveredIcon | null }>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  forRoot(root: string, pick?: IconPick): DiscoveredIcon | null {
    // Keys are always resolved absolute paths. Most callers already have one.
    const direct = this.cache.get(root);
    const key = direct ? root : resolve(root);
    const hit = direct ?? this.cache.get(key);
    const t = this.now();
    // Another pick is looked up at once: it was just changed in the work system.
    if (hit && hit.pick === pick && t - hit.at < CACHE_MS) return hit.icon;
    const icon = discoverProjectIcon(key, pick);
    this.cache.set(key, { at: t, pick, icon });
    return icon;
  }
}
