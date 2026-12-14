/**
 * The time zone the app shows times in (setting "Time zone"; saved in this browser).
 *
 * Only what is SHOWN follows it: the time axis, the crosshair, the legend, the replay clock and the replay start you
 * type. Data is still kept and requested in UTC seconds, and whole days (the From / To days, one profile per day,
 * the session VWAP, CVD reset) still begin at 00:00 UTC.
 */
import { TickMarkType, type Time } from "lightweight-charts";

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "local" = this computer's zone. */
export const TIME_ZONES: [string, string][] = [
  ["UTC", "UTC"],
  ["local", "This computer"],
  ["Europe/Athens", "Athens"],
  ["Europe/London", "London"],
  ["Europe/Berlin", "Berlin / Paris"],
  ["Europe/Istanbul", "Istanbul"],
  ["Europe/Moscow", "Moscow"],
  ["America/New_York", "New York"],
  ["America/Chicago", "Chicago"],
  ["America/Los_Angeles", "Los Angeles"],
  ["America/Sao_Paulo", "São Paulo"],
  ["Asia/Dubai", "Dubai"],
  ["Asia/Kolkata", "India"],
  ["Asia/Singapore", "Singapore"],
  ["Asia/Hong_Kong", "Hong Kong"],
  ["Asia/Shanghai", "Shanghai"],
  ["Asia/Tokyo", "Tokyo"],
  ["Australia/Sydney", "Sydney"],
];

const KEY = "orderflow.timeZone";
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export const tz = { id: "UTC", zone: "UTC" };
const listeners: (() => void)[] = [];
export function onTimeZoneChange(f: () => void) { listeners.push(f); }

function valid(zone: string) {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: zone }); return true; } catch { return false; }
}

export function loadTimeZone(): string {
  try {
    const v = localStorage.getItem(KEY);
    if (v && (v === "local" || valid(v))) return v;
  } catch { /* storage blocked: default */ }
  return "UTC";
}

export function setTimeZone(id: string) {
  const zone = id === "local" ? localZone() : id;
  tz.id = valid(zone) ? id : "UTC";
  tz.zone = valid(zone) ? zone : "UTC";
  fmt = null;
  try { localStorage.setItem(KEY, tz.id); } catch { /* not saved, still applied */ }
  for (const f of listeners) f();
}

let fmt: Intl.DateTimeFormat | null = null;
interface Wall { y: number; mo: number; d: number; h: number; mi: number; s: number }
const wallCache = new Map<number, Wall>();

/** Wall clock in the chosen zone at UTC second t (mo 0-11). */
export function wall(t: number): Wall {
  if (tz.zone === "UTC") {
    const x = new Date(t * 1000);
    return { y: x.getUTCFullYear(), mo: x.getUTCMonth(), d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes(), s: x.getUTCSeconds() };
  }
  const k = Math.floor(t);
  const c = wallCache.get(k);
  if (c && fmt) return c;
  if (!fmt) {
    wallCache.clear();
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz.zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
  }
  const p: Record<string, number> = {};
  for (const x of fmt.formatToParts(new Date(k * 1000))) if (x.type !== "literal") p[x.type] = Number(x.value);
  const w = { y: p.year, mo: p.month - 1, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
  if (wallCache.size > 5000) wallCache.clear();
  wallCache.set(k, w);
  return w;
}

/** Seconds the chosen zone is ahead of UTC at UTC second t. */
export function offsetAt(t: number): number {
  const w = wall(t);
  return Math.round((Date.UTC(w.y, w.mo, w.d, w.h, w.mi, w.s) / 1000 - Math.floor(t)));
}

/** A wall clock time in the chosen zone -> UTC seconds. */
export function fromWall(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number {
  const naive = Date.UTC(y, mo, d, h, mi, s) / 1000;
  let t = naive - offsetAt(naive);
  t = naive - offsetAt(t); // second pass: right across a daylight saving change
  return t;
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** "+2", "-4", "+5:30" */
function offsetText(t: number) {
  const o = offsetAt(t), a = Math.abs(o);
  const h = Math.floor(a / 3600), m = Math.round((a % 3600) / 60);
  return `${o < 0 ? "-" : "+"}${h}${m ? ":" + p2(m) : ""}`;
}

/** Short name of the zone, e.g. "UTC", "Athens (UTC+2)". */
export function tzLabel(t = Date.now() / 1000): string {
  if (tz.zone === "UTC") return "UTC";
  const name = TIME_ZONES.find(([id]) => id === tz.id)?.[1];
  const shown = tz.id === "local" ? tz.zone.split("/").pop()!.replace(/_/g, " ") : name ?? tz.zone;
  return `${shown} (UTC${offsetText(t)})`;
}

/** "10 Oct 2025" */
export function fmtWallDay(t: number) {
  const w = wall(t);
  return `${w.d} ${MONTHS[w.mo]} ${w.y}`;
}

/** "21:00" or "21:00:00" */
export function fmtClock(t: number, seconds = false) {
  const w = wall(t);
  return `${p2(w.h)}:${p2(w.mi)}${seconds ? ":" + p2(w.s) : ""}`;
}

/** "10 Oct 2025 21:00:00" (or without seconds) in the chosen zone. */
export function fmtStamp(t: number, seconds = true) {
  return `${fmtWallDay(t)} ${fmtClock(t, seconds)}`;
}

/** "10 Oct 2025 21:00:00", "10 Oct 2025 21:00", "2025-10-10 21:00:00" or "2025-10-10T21:00:00" in the chosen zone -> seconds */
export function parseStamp(text: string): number | null {
  const v = text.trim();
  let m = /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (m) {
    const mo = MONTHS.findIndex((x) => x.toLowerCase() === m![2].toLowerCase());
    if (mo < 0) return null;
    const t = fromWall(Number(m[3]), mo, Number(m[1]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
    return Number.isFinite(t) ? t : null;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (m) {
    const t = fromWall(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * Labels of the time axis. The chart places its marks on UTC boundaries; a date mark that does not fall on
 * midnight in the chosen zone also shows its time, so it never claims a day starts where it does not.
 */
export function tickMark(time: Time, type: TickMarkType): string {
  const t = time as number, w = wall(t);
  switch (type) {
    case TickMarkType.Year: return w.h || w.mi ? `${w.d} ${MONTHS[w.mo]} ${fmtClock(t)}` : String(w.y);
    case TickMarkType.Month: return w.h || w.mi ? `${w.d} ${MONTHS[w.mo]} ${fmtClock(t)}` : MONTHS[w.mo];
    case TickMarkType.DayOfMonth: return w.h || w.mi ? `${w.d} ${MONTHS[w.mo]} ${fmtClock(t)}` : `${w.d} ${MONTHS[w.mo]}`;
    case TickMarkType.Time: return fmtClock(t);
    case TickMarkType.TimeWithSeconds: return fmtClock(t, true);
  }
  return fmtClock(t);
}

// ------------------------------------------------------------------ any zone (market sessions)
const zoneFmts = new Map<string, Intl.DateTimeFormat>();

/** Seconds `zone` is ahead of UTC at UTC second t. */
export function zoneOffset(zone: string, t: number): number {
  if (zone === "UTC") return 0;
  let f = zoneFmts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
    zoneFmts.set(zone, f);
  }
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(Math.floor(t) * 1000))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return Math.round(Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) / 1000 - Math.floor(t));
}

/** Wall clock time in `zone` on the calendar day of UTC midnight `day` -> UTC seconds. */
export function zoneTime(zone: string, day: number, minutes: number): number {
  const naive = day + minutes * 60;
  let t = naive - zoneOffset(zone, naive);
  t = naive - zoneOffset(zone, t);
  return t;
}

/** Weekday (0 = Sunday) of the calendar day of UTC midnight `day`. */
export const weekday = (day: number) => new Date(day * 1000).getUTCDay();

export const isZone = (zone: string) => { try { new Intl.DateTimeFormat("en-GB", { timeZone: zone }); return true; } catch { return false; } };
