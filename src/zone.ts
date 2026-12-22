const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * The runtime's own name for `zone` when it's a time zone it knows (an IANA name, "Europe/Copenhagen"); else null. The
 * name as the runtime spells it, so "eUrOpE/lOnDoN" is "Europe/London", and offsets ("+01:23") are refused: phones send
 * names, and either would let a request name endless new zones for the formatters below (FAB-API-4). Names with no
 * slash ("Japan", "GMT") are real IANA names and stay.
 */
export function validZone(zone: unknown): string | null {
  if (typeof zone !== "string" || !zone || zone.length > 64 || /^[+-]/.test(zone)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

// Formatters are kept per use and zone, since making one is slow. The zone comes from requests, and every account's
// brain in an isolate shares this module, so the cache is emptied past 64: a request naming new zones costs a rebuild,
// never memory (each holds about 28 KB outside the JS heap; FAB-API-4).
const FORMATS_MAX = 64;
const formats = new Map<string, Intl.DateTimeFormat>();

/** The formatter for `use` in `zone`, made with `make` the first time. */
export function formatIn(use: string, zone: string, make: () => Intl.DateTimeFormat): Intl.DateTimeFormat {
  const key = `${use} ${zone}`;
  let f = formats.get(key);
  if (!f) {
    if (formats.size >= FORMATS_MAX) formats.clear();
    formats.set(key, (f = make()));
  }
  return f;
}

/** How many formatters are kept, for tests. */
export const formatsHeld = () => formats.size;

/** `at` on the clock in `zone`: its local date ("2026-11-19"), hour (0-23), minute and weekday. */
export function clockOf(at: number, zone: string): { date: string; hour: number; minute: number; weekday: string } {
  const f = formatIn("clock", zone, () => new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "long", hourCycle: "h23" }));
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, minute: Number(p.minute), weekday: p.weekday };
}

/** The local date after `date` ("2026-11-19" → "2026-11-20"). */
export function nextDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + DAY).toISOString().slice(0, 10);
}

/** The local date before `date`. */
export function prevDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - DAY).toISOString().slice(0, 10);
}

