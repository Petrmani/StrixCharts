/**
 * The look of the profiles and the VWAP (colours, line width and style, profile width), chosen under their
 * "Style" settings and saved in this browser.
 */
export type LineDash = "solid" | "dashed" | "dotted" | "none";

export interface ProfileLook {
  va: string;          // volume bars inside the value area
  out: string;         // volume bars outside it
  poc: string;         // the POC bar
  buy: string;         // buy / positive delta
  sell: string;        // sell / negative delta
  pocLine: string; pocWidth: number; pocDash: LineDash;
  vaLine: string; vaWidth: number; vaDash: LineDash;
  lineOpacity: number; // 0.1..1
  width: number;       // longest bar, % of its period's width
  visWidth: number;    // visible-range column, % of the chart's width
}

export interface VwapLook {
  color: string; width: number; dash: LineDash;
  band: string; bandWidth: number; bandDash: LineDash;
}

export const PROFILE_LOOK: ProfileLook = {
  va: "#3f7fe0", out: "#2a4670", poc: "#f5b942", buy: "#4fa32f", sell: "#b81e48",
  pocLine: "#f5b942", pocWidth: 1, pocDash: "solid",
  vaLine: "#78a5eb", vaWidth: 1, vaDash: "dotted",
  lineOpacity: 0.5, width: 18, visWidth: 13,
};

export const VWAP_LOOK: VwapLook = {
  color: "#c297ff", width: 2, dash: "solid",
  band: "#c297ff", bandWidth: 1, bandDash: "dashed",
};

const hex = (v: unknown, d: string) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : d);
const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && v >= lo && v <= hi ? v : d);
const dash = (v: unknown, d: LineDash): LineDash => (v === "solid" || v === "dashed" || v === "dotted" || v === "none" ? v : d);

function load(key: string): Record<string, unknown> {
  try { return JSON.parse(localStorage.getItem(key) ?? "{}") ?? {}; } catch { return {}; }
}
function save(key: string, v: object) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* not remembered */ }
}

const PK = "orderflow.profileLook", VK = "orderflow.vwapLook";

export function loadProfileLook(): ProfileLook {
  const s = load(PK), d = PROFILE_LOOK;
  return {
    va: hex(s.va, d.va), out: hex(s.out, d.out), poc: hex(s.poc, d.poc), buy: hex(s.buy, d.buy), sell: hex(s.sell, d.sell),
    pocLine: hex(s.pocLine, d.pocLine), pocWidth: num(s.pocWidth, 1, 4, d.pocWidth), pocDash: dash(s.pocDash, d.pocDash),
    vaLine: hex(s.vaLine, d.vaLine), vaWidth: num(s.vaWidth, 1, 4, d.vaWidth), vaDash: dash(s.vaDash, d.vaDash),
    lineOpacity: num(s.lineOpacity, 0.1, 1, d.lineOpacity), width: num(s.width, 5, 60, d.width), visWidth: num(s.visWidth, 5, 40, d.visWidth),
  };
}
export const saveProfileLook = (l: ProfileLook) => save(PK, l);

export function loadVwapLook(): VwapLook {
  const s = load(VK), d = VWAP_LOOK;
  return {
    color: hex(s.color, d.color), width: num(s.width, 1, 4, d.width), dash: dash(s.dash, d.dash),
    band: hex(s.band, d.band), bandWidth: num(s.bandWidth, 1, 4, d.bandWidth), bandDash: dash(s.bandDash, d.bandDash),
  };
}
export const saveVwapLook = (l: VwapLook) => save(VK, l);

/** "#rrggbb" + opacity -> "rgba(...)" */
export function rgba(c: string, a: number) {
  const n = parseInt(c.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, a))})`;
}

/** A darker shade of a colour (bars outside the value area). */
export function darker(c: string, f = 0.55) {
  const n = parseInt(c.slice(1), 16);
  const ch = (s: number) => Math.round(((n >> s) & 255) * f).toString(16).padStart(2, "0");
  return `#${ch(16)}${ch(8)}${ch(0)}`;
}
