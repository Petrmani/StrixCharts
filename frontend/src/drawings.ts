/**
 * Drawing tools: trend line, horizontal line, horizontal ray, box, Fibonacci, channel, path, circle, ellipse,
 * brush, highlighter, price range (change and percent), long and short positions, and text notes.
 * (The tools and their behaviour follow execflow's Chart Studio; the text note is StrixCharts' own.)
 *
 * Drawings belong to a symbol and are kept at their prices and times (UTC seconds), so they stay put on every
 * timeframe and in history, replay and live. They are saved on the server (data/drawings/<SYMBOL>.json), with
 * their style.
 *
 * Mouse: pick a tool, click to place (two-point tools: two clicks, or drag; brush and highlighter: drag; path:
 * click for every point, Enter or double click to finish). With the pointer tool: drag a drawing to move it, drag
 * a handle to reshape it, Delete removes the selected one, Esc deselects / cancels.
 * A selected drawing shows a small style bar (colour, thickness, line style; fill and its opacity, midline,
 * Fibonacci levels where the tool has them; size and bold for notes). A new drawing gets the style last used
 * for its tool.
 *
 * Magnet (can be switched off): a point goes to the middle of the candle under the mouse (where the wick is) and,
 * when it is within a few pixels of it, to that candle's open, high, low or close.
 */
import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesType, Time } from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import { ui } from "./ui";

export type Kind = "trend" | "hline" | "hray" | "rect" | "text" | "fib" | "channel" | "path" | "circle" | "ellipse"
  | "brush" | "highlighter" | "range" | "long" | "short";
export type Tool = "select" | Kind;
export interface Pt { t: number; p: number }
export type Dash = "solid" | "dashed" | "dotted" | "none";
export interface Style {
  color: string;      // line / border / text colour
  width: number;      // px (0: no line, for the tools that fill)
  dash: Dash;         // "none" only for rectangle borders
  fill: string;       // rectangles (the other tools fill with their line colour)
  fillOpacity: number;
  size: number;       // notes: font size (px at Normal text size)
  bold: boolean;
  midline: boolean;   // boxes and channels
  fibLevels: number[]; // Fibonacci
}
export interface Drawing {
  id: string; kind: Kind; a: Pt; b?: Pt; text?: string; color: string; style?: Partial<Style>;
  pts?: Pt[];         // path, brush, highlighter (a = first point, b = last)
  offset?: number;    // channel: price distance of the parallel line
  stop?: number;      // long / short: stop price (a = entry, b = target)
}

/** Chart Studio's Fibonacci levels; 0 and 1 are always shown. */
export const FIB_LEVELS = [0, 0.382, 0.618, 0.75, 1, 1.272, 1.414, 1.618, 2.272, 2.414, 2.618, 3.272, 3.414, 3.618, 4.272, 4.414, 4.618];
export const DEFAULT_FIB_LEVELS = [0, 0.618, 0.75, 1];

export const COLORS: Record<Kind, string> = {
  trend: "#58a6ff", hline: "#e3b341", hray: "#d2a8ff", rect: "#3fb950", text: "#e6edf3",
  fib: "#c6b0da", channel: "#58a6ff", path: "#d2a8ff", circle: "#3fb950", ellipse: "#3fb950",
  brush: "#e6edf3", highlighter: "#e3b341", range: "#58a6ff", long: "#c6b0da", short: "#c6b0da",
};
const BULL = "#26a69a", BEAR = "#ef5350", LABEL_BG = "#0b0e13";

const BASE: Style = { color: "#58a6ff", width: 2, dash: "solid", fill: "#3fb950", fillOpacity: 0.12, size: 12, bold: false, midline: false, fibLevels: DEFAULT_FIB_LEVELS };
const base = (kind: Kind, more: Partial<Style> = {}): Style => ({ ...BASE, color: COLORS[kind], ...more });
export const DEFAULT_STYLE: Record<Kind, Style> = {
  trend: base("trend"),
  hline: base("hline"),
  hray: base("hray"),
  rect: base("rect", { width: 1, fill: COLORS.rect }),
  text: base("text"),
  fib: base("fib", { width: 1 }),
  channel: base("channel", { fillOpacity: 0.15, midline: true }),
  path: base("path"),
  circle: base("circle", { fillOpacity: 0.15 }),
  ellipse: base("ellipse", { fillOpacity: 0.15 }),
  brush: base("brush"),
  highlighter: base("highlighter", { fillOpacity: 0.15 }),
  range: base("range", { fillOpacity: 0.15 }),
  long: base("long", { width: 0, fillOpacity: 0.15 }),
  short: base("short", { width: 0, fillOpacity: 0.15 }),
};
/** The style a new drawing starts with (a box gets the midline, as in Chart Studio; boxes saved before have none). */
const NEW_STYLE: Record<Kind, Style> = { ...DEFAULT_STYLE, rect: { ...DEFAULT_STYLE.rect, midline: true } };

/** A drawing's full style (drawings saved before m18 have only a colour). */
export function styleOf(d: Drawing): Style {
  return { ...DEFAULT_STYLE[d.kind], color: d.color, ...d.style };
}

/** The Fibonacci levels to show: the chosen ones, always with 0 and 1, in Chart Studio's order. */
export function fibonacciLevels(s: { fibLevels?: number[] }) {
  const selected = s.fibLevels ?? DEFAULT_FIB_LEVELS;
  return FIB_LEVELS.filter((level) => level === 0 || level === 1 || selected.includes(level));
}
export function fibonacciPrice(d: Drawing, level: number) {
  return d.b!.p + (d.a.p - d.b!.p) * level;
}

const TWO_POINT = new Set<Kind>(["trend", "rect", "fib", "channel", "circle", "ellipse", "range", "long", "short"]);
const FREEHAND = new Set<Kind>(["path", "brush", "highlighter"]);
const MAX_POINTS = 200;

const STYLE_KEY = "orderflow.drawStyle";

/** What the drawings need from the chart (all in CSS pixels of the price pane). */
export interface DrawingHost {
  x(t: number): number | null;
  y(p: number): number | null;
  t(x: number): number | null;
  p(y: number): number | null;
  /** the candle at time t (the one whose time span holds t): [open time, open, high, low, close, length in s] */
  candleAt(t: number): [number, number, number, number, number, number] | null;
  paneHeight(): number;
  symbol(): string;
}

/** A part of a drawing that can be dragged: "body" (the whole drawing), "a", "b", "stop", "extent", "offset", "p:<i>". */
type Part = string;
type Handle = { name: Part; x: number; y: number };
type Drag = { id: string; part: Part; from: { x: number; y: number }; orig: Drawing } | null;

const priceOk = (p: number) => Number.isFinite(p) && p > 0 && p <= 1e12;

/** Chart Studio's checks that still apply here (positive prices, long / short sides, a channel with a width). */
function validDrawing(d: Drawing) {
  if (!priceOk(d.a.p) || (d.b && !priceOk(d.b.p))) return false;
  if (d.kind === "long") return d.stop !== undefined && priceOk(d.stop) && d.stop < d.a.p && d.b!.p > d.a.p;
  if (d.kind === "short") return d.stop !== undefined && priceOk(d.stop) && d.stop > d.a.p && d.b!.p < d.a.p;
  if (d.kind === "channel") return Number.isFinite(d.offset) && d.offset !== 0 && priceOk(d.a.p + d.offset!) && priceOk(d.b!.p + d.offset!);
  if (FREEHAND.has(d.kind)) return Array.isArray(d.pts) && d.pts.length >= 2 && d.pts.every((p) => priceOk(p.p));
  return true;
}

/** Price change and percent of a range drawing. */
function priceRangeLabel(d: Drawing, fmt: (p: number) => string) {
  const change = d.b!.p - d.a.p;
  const percent = change / d.a.p * 100;
  const sign = change > 0 ? "+" : "";
  return `${sign}${fmt(change)} (${sign}${percent.toFixed(2)}%)`;
}

export class Drawings {
  items: Drawing[] = [];
  tool: Tool = "select";
  magnet = true;
  selected: string | null = null;
  /** the style last used per tool (a new drawing starts with it); remembered in this browser */
  lastStyle: Record<Kind, Style>;
  private drag: Drag = null;
  private pending: Drawing | null = null;      // a two-point drawing waiting for its second point
  private pendingTo: Pt | null = null;         // (where the mouse put that second point)
  private stroke: { d: Drawing; from: { x: number; y: number } } | null = null; // brush / highlighter being drawn
  private path: Drawing | null = null;         // a path being clicked in
  private pathPts: Pt[] = [];
  private captured = false;
  private prim: DrawPrimitive;
  private saveTimer: number | undefined;
  private loadedFor = "";
  private undo: Drawing[] | null = null;
  private bar: StyleBar;
  onChange: () => void = () => {};             // toolbar state (selected tool, undo button)

  constructor(private chart: IChartApi, private wrap: HTMLElement, private host: DrawingHost) {
    this.prim = new DrawPrimitive(this);
    wrap.addEventListener("pointerdown", this.down, true);
    wrap.addEventListener("pointermove", this.move, true);
    wrap.addEventListener("pointerup", this.up, true);
    wrap.addEventListener("dblclick", this.dbl, true);
    window.addEventListener("keydown", this.key);
    this.lastStyle = { ...NEW_STYLE };
    try {
      const saved = JSON.parse(localStorage.getItem(STYLE_KEY) ?? "{}");
      for (const k of Object.keys(NEW_STYLE) as Kind[]) if (saved[k]) this.lastStyle[k] = { ...NEW_STYLE[k], ...saved[k] };
    } catch { /* defaults */ }
    this.bar = new StyleBar(wrap, (patch) => this.restyle(patch));
  }

  /** The drawings ride on the candle series that is shown (plain candles or footprint), so they are drawn on top
   * of it: drawn on the pane they would end up under the footprint cells. */
  private carrier: ISeriesApi<SeriesType, Time> | null = null;
  setCarrier(series: ISeriesApi<SeriesType, Time>) {
    if (series === this.carrier) return;
    this.carrier?.detachPrimitive(this.prim);
    this.carrier = series;
    series.attachPrimitive(this.prim);
  }
  redraw() { this.prim.requestUpdate(); }

  // ---------------------------------------------------------------- saving (per symbol, on the server)
  async load(symbol: string) {
    if (symbol === this.loadedFor) return;
    this.cancelGesture();
    this.loadedFor = symbol;
    this.items = [];
    this.select(null);
    this.undo = null;
    try {
      const r = await fetch(`/api/drawings?${new URLSearchParams({ symbol })}`);
      if (r.ok && this.loadedFor === symbol) this.items = await r.json();
    } catch { /* none */ }
    this.redraw();
    this.onChange();
  }

  private save() {
    const symbol = this.loadedFor, body = JSON.stringify(this.items.filter((d) => d !== this.pending && d !== this.path && d !== this.stroke?.d));
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      fetch(`/api/drawings?${new URLSearchParams({ symbol })}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body })
        .catch(() => {});
    }, 300);
  }

  private changed() { this.save(); this.redraw(); this.onChange(); this.syncBar(); }

  /** Drops a drawing that is still being made (second point, path clicks, a brush stroke). */
  private cancelGesture() {
    const unfinished = [this.pending, this.path, this.stroke?.d];
    if (unfinished.some(Boolean)) this.items = this.items.filter((z) => !unfinished.includes(z));
    if (this.pending) this.drag = null; // (a drawing being moved stays where it is)
    this.pending = null; this.pendingTo = null; this.path = null; this.pathPts = []; this.stroke = null;
    if (this.captured) this.release();
  }

  setTool(t: Tool) {
    this.cancelGesture();
    this.tool = t;
    this.wrap.classList.toggle("drawing-tool", t !== "select");
    this.redraw();
    this.onChange();
  }

  clearAll() {
    if (!this.items.length) return;
    this.cancelGesture();
    this.undo = this.items;
    this.items = [];
    this.select(null);
    this.changed();
  }

  canUndo() { return this.undo !== null; }
  undoClear() { if (this.undo) { this.items = this.undo; this.undo = null; this.changed(); } }
  forgetUndo() { this.undo = null; this.onChange(); }

  remove(id: string) { this.items = this.items.filter((d) => d.id !== id); if (this.selected === id) this.select(null); this.changed(); }

  // ---------------------------------------------------------------- selection and style
  select(id: string | null) {
    this.selected = id;
    this.syncBar();
  }

  private syncBar() {
    const d = this.selected ? this.items.find((z) => z.id === this.selected) : undefined;
    this.bar.show(d && !this.drag ? d : null);
  }

  /** Change the selected drawing's style; it also becomes the style for the next drawing of that tool. */
  restyle(patch: Partial<Style>) {
    const d = this.items.find((z) => z.id === this.selected);
    if (!d) return;
    const s = { ...styleOf(d), ...patch };
    delete (s as Partial<Style> & { opacity?: number }).opacity; // (m18 had line opacity; lines are always opaque now)
    d.style = s;
    d.color = s.color;
    this.lastStyle[d.kind] = { ...s };
    try { localStorage.setItem(STYLE_KEY, JSON.stringify(this.lastStyle)); } catch { /* not remembered */ }
    this.changed();
  }

  // ---------------------------------------------------------------- mouse
  private local(e: PointerEvent | MouseEvent) {
    const r = this.wrap.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** A point under the mouse. With the magnet: in the middle of the candle there (where its wick is), and on its
   * open, high, low or close when within a few pixels of one. `keepTime`: horizontal lines (only the price counts). */
  point(x: number, y: number, keepTime = false): Pt | null {
    const t = this.host.t(x), p = this.host.p(y);
    if (t === null || p === null) return null;
    if (!this.magnet) return { t, p };
    const c = this.host.candleAt(t);
    if (!c) return { t, p };
    const mid = keepTime ? t : c[0] + c[5] / 2;
    let best: Pt = { t: mid, p }, bestD = 12 * ui.ts;
    for (const v of c.slice(1, 5)) {
      const yy = this.host.y(v);
      if (yy !== null && Math.abs(yy - y) < bestD) { bestD = Math.abs(yy - y); best = { t: mid, p: v }; }
    }
    return best;
  }

  /** The point under the mouse without the magnet (freehand strokes). */
  private rawPoint(x: number, y: number): Pt | null {
    const t = this.host.t(x), p = this.host.p(y);
    return t === null || p === null ? null : { t, p };
  }

  private capture(e: PointerEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.wrap.setPointerCapture(e.pointerId);
    this.captured = true;
    this.chart.applyOptions({ handleScroll: false, handleScale: false });
  }

  private release() { this.captured = false; this.chart.applyOptions({ handleScroll: true, handleScale: true }); }

  /** Picking a replay start or drawing a custom profile: those get the clicks, not the drawings. */
  private otherMode() { return this.wrap.classList.contains("picking") || this.wrap.classList.contains("drawing"); }

  private newDrawing(kind: Kind, a: Pt): Drawing {
    const style = { ...this.lastStyle[kind] };
    return { id: Math.random().toString(36).slice(2, 10), kind, a, color: style.color, style };
  }

  /** The second point of a drawing being made (Chart Studio's newDrawing: a channel starts half as wide as it is
   * tall, a long / short puts its target at the mouse and its stop half as far on the other side). */
  private setPendingB(d: Drawing, pt: Pt) {
    this.pendingTo = pt;
    d.b = { ...pt };
    if (d.kind === "channel") d.offset = Math.max(Math.abs(pt.p - d.a.p) / 2, d.a.p * 0.005);
    if (d.kind === "long" || d.kind === "short") {
      const direction = d.kind === "long" ? 1 : -1;
      const distance = Math.max(Math.abs(pt.p - d.a.p), d.a.p * 0.001);
      d.b.p = d.a.p + direction * distance;
      d.stop = d.a.p - direction * distance / 2;
    }
  }

  private down = (e: PointerEvent) => {
    if (e.button !== 0 || (this.otherMode() && !this.pending && !this.path)) return;
    const { x, y } = this.local(e);
    if (y > this.host.paneHeight() || (e.target as HTMLElement).closest(".draw-bar, .draw-style, .draw-input, .auto-scale, .lv-latest, .overlay")) return;
    if (this.tool !== "select") {
      const kind = this.tool;
      if (kind === "brush" || kind === "highlighter") { // drag to draw
        const pt = this.rawPoint(x, y);
        if (!pt) return;
        this.capture(e);
        const d = this.newDrawing(kind, pt);
        d.b = { ...pt };
        d.pts = [{ ...pt }, { ...pt }];
        this.items.push(d);
        this.stroke = { d, from: { x, y } };
        this.redraw();
        return;
      }
      const pt = this.point(x, y, kind === "hline");
      if (!pt) return;
      this.capture(e);
      if (kind === "path") { // a click for every point
        if (!this.path) {
          this.path = this.newDrawing("path", pt);
          this.pathPts = [];
          this.items.push(this.path);
        }
        const last = this.pathPts[this.pathPts.length - 1];
        const lx = last ? this.host.x(last.t) : null, ly = last ? this.host.y(last.p) : null;
        if (this.pathPts.length < MAX_POINTS && (!last || lx === null || ly === null || Math.hypot(lx - x, ly - y) > 3)) this.pathPts.push(pt);
        this.pathDraft(pt);
        return;
      }
      if (this.pending) { // second click of a two-point drawing
        this.setPendingB(this.pending, pt);
        this.finishPending();
        return;
      }
      const d = this.newDrawing(kind, pt);
      if (TWO_POINT.has(kind)) {
        this.setPendingB(d, pt);
        this.pending = d;
        this.drag = { id: d.id, part: "b", from: { x, y }, orig: d };
        this.items.push(d);
        this.redraw();
        return;
      }
      if (kind === "text") {
        this.items.push(d);
        this.select(d.id);
        this.setTool("select");
        this.editText(d, true);
        return;
      }
      this.items.push(d);
      this.select(d.id);
      this.setTool("select");
      this.changed();
      return;
    }
    const hit = this.hit(x, y);
    if (!hit) { if (this.selected) { this.select(null); this.redraw(); } return; }
    this.capture(e);
    this.selected = hit.id;
    const d = this.items.find((z) => z.id === hit.id)!;
    this.drag = { id: d.id, part: hit.part, from: { x, y }, orig: JSON.parse(JSON.stringify(d)) };
    this.syncBar();
    this.redraw();
  };

  /** The path so far, with its last point at the mouse. */
  private pathDraft(mouse: Pt) {
    const d = this.path!;
    d.pts = [...this.pathPts.slice(0, MAX_POINTS - 1), mouse];
    d.a = { ...d.pts[0] };
    d.b = { ...mouse };
    this.redraw();
  }

  private move = (e: PointerEvent) => {
    const { x, y } = this.local(e);
    if (this.stroke) { // brush / highlighter: a point every couple of pixels
      e.stopPropagation();
      const d = this.stroke.d, pts = d.pts!, last = pts[pts.length - 1];
      const pt = this.rawPoint(x, y), lx = this.host.x(last.t), ly = this.host.y(last.p);
      if (pt && (lx === null || ly === null || Math.hypot(lx - x, ly - y) >= 2)) {
        if (pts.length < MAX_POINTS) pts.push(pt); else pts[pts.length - 1] = pt;
        d.b = { ...pts[pts.length - 1] };
        this.redraw();
      }
      return;
    }
    if (this.path && !this.drag) {
      const pt = this.point(x, y);
      if (pt) this.pathDraft(pt);
      return;
    }
    if (this.pending && !this.drag) { // second point follows the mouse
      const pt = this.point(x, y);
      if (pt) { this.setPendingB(this.pending, pt); this.redraw(); }
      return;
    }
    if (!this.drag) {
      if (this.tool === "select") this.wrap.classList.toggle("over-drawing", !this.otherMode() && !!(y < this.host.paneHeight() && this.hit(x, y)));
      return;
    }
    e.stopPropagation();
    const d = this.items.find((z) => z.id === this.drag!.id);
    if (!d) return;
    if (this.drag.part === "body") {
      const o = this.drag.orig, dx = x - this.drag.from.x, dy = y - this.drag.from.y;
      const shiftP = (p: number) => { const ya = this.host.y(p); return (ya === null ? null : this.host.p(ya + dy)) ?? p; };
      const shift = (pt: Pt): Pt => {
        const xa = this.host.x(pt.t);
        const t = xa === null ? pt.t : this.host.t(xa + dx);
        return { t: t ?? pt.t, p: shiftP(pt.p) };
      };
      const next: Drawing = { ...d, a: shift(o.a) };
      if (o.b) next.b = shift(o.b);
      if (o.pts) next.pts = o.pts.map(shift);
      if (o.stop !== undefined) next.stop = shiftP(o.stop);
      if (validDrawing(next)) Object.assign(d, next);
    } else if (this.pending === d) {
      const pt = this.point(x, y);
      if (pt) this.setPendingB(d, pt);
    } else {
      const pt = this.point(x, y, d.kind === "hline");
      if (pt) this.moveHandle(d, this.drag.part, pt);
    }
    this.redraw();
  };

  /** Chart Studio's moveDrawing for a handle: a point, the stop, the target's time, the channel's width. A change
   * that would make the drawing invalid (a stop on the wrong side of the entry...) is not taken. */
  private moveHandle(d: Drawing, part: Part, pt: Pt) {
    const next: Drawing = JSON.parse(JSON.stringify(d));
    if (part.startsWith("p:") && next.pts) {
      next.pts[Number(part.slice(2))] = { ...pt };
      next.a = { ...next.pts[0] }; next.b = { ...next.pts[next.pts.length - 1] };
    } else if (part === "offset") next.offset = pt.p - next.a.p;
    else if (part === "stop") next.stop = pt.p;
    else if (part === "extent") next.b!.t = pt.t;
    else if (part === "a") next.a = pt;
    else if (part === "b") next.b = pt;
    if (validDrawing(next)) Object.assign(d, next);
  }

  private up = (e: PointerEvent) => {
    if (this.stroke) {
      e.stopPropagation();
      const { x, y } = this.local(e), s = this.stroke;
      this.stroke = null;
      this.release();
      if (Math.hypot(x - s.from.x, y - s.from.y) > 4 && validDrawing(s.d)) {
        this.selected = s.d.id;
        this.setTool("select");
      } else this.items = this.items.filter((z) => z !== s.d);
      this.changed();
      return;
    }
    if (!this.drag) { if (this.captured) this.release(); return; }
    e.stopPropagation();
    const { x, y } = this.local(e);
    const moved = Math.hypot(x - this.drag.from.x, y - this.drag.from.y) > 4;
    this.drag = null;
    this.release();
    if (this.pending) {
      if (moved) this.finishPending(); // dragged out: done; else wait for the second click
      return;
    }
    this.changed();
  };

  private finishPending() {
    const d = this.pending!, to = this.pendingTo ?? d.b!;
    this.pending = null;
    this.pendingTo = null;
    this.drag = null;
    if (this.captured) this.release();
    const xa = this.host.x(d.a.t), xb = this.host.x(to.t), ya = this.host.y(d.a.p), yb = this.host.y(to.p);
    if ((xa !== null && xb !== null && ya !== null && yb !== null && Math.hypot(xa - xb, ya - yb) < 3) || !validDrawing(d)) {
      this.items = this.items.filter((z) => z !== d); // a click without a second point: nothing
    } else {
      this.selected = d.id;
    }
    this.setTool("select");
    this.changed();
  }

  /** Enter or a double click: the path is done (with at least two points). */
  private finishPath() {
    const d = this.path;
    if (!d) return;
    this.path = null;
    d.pts = this.pathPts.slice(0, MAX_POINTS);
    this.pathPts = [];
    if (d.pts.length >= 2) {
      d.a = { ...d.pts[0] }; d.b = { ...d.pts[d.pts.length - 1] };
      this.selected = d.id;
    } else this.items = this.items.filter((z) => z !== d);
    this.setTool("select");
    this.changed();
  }

  private dbl = (e: MouseEvent) => {
    if (this.path) { e.preventDefault(); e.stopPropagation(); this.finishPath(); return; }
    if (this.otherMode()) return;
    const { x, y } = this.local(e);
    const hit = this.hit(x, y);
    const d = hit && this.items.find((z) => z.id === hit.id);
    if (d?.kind === "text") { e.stopPropagation(); this.editText(d, false); }
  };

  private key = (e: KeyboardEvent) => {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test((e.target as HTMLElement).tagName)) return;
    if (e.key === "Enter" && this.path) { e.preventDefault(); this.finishPath(); return; }
    if ((e.key === "Delete" || e.key === "Backspace") && this.selected) { e.preventDefault(); this.remove(this.selected); }
    if (e.key === "Escape") {
      this.cancelGesture();
      this.select(null);
      if (this.tool !== "select") this.setTool("select"); else this.redraw();
    }
  };

  /** A small text box over the chart to type or change a note. */
  private editText(d: Drawing, isNew: boolean) {
    const x = this.host.x(d.a.t), y = this.host.y(d.a.p);
    if (x === null || y === null) return;
    const input = document.createElement("input");
    input.className = "draw-input";
    input.value = d.text ?? "";
    input.placeholder = "Note (Enter to place)";
    input.style.left = `${x}px`;
    input.style.top = `${y - 14 * ui.ts}px`;
    this.wrap.appendChild(input);
    // focus once the click that placed the note is over (the mouse press would take the focus away again)
    setTimeout(() => { input.focus(); input.onblur = () => finish(true); }, 0);
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      const text = input.value.trim();
      input.remove();
      if (keep && text) d.text = text;
      else if (isNew || (keep && !text)) { this.items = this.items.filter((z) => z !== d); this.select(null); }
      this.changed();
    };
    input.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); if (ev.key === "Escape") finish(!isNew); };
  }

  // ---------------------------------------------------------------- geometry
  /** Screen geometry of a drawing (null if off screen in a way that cannot be drawn). */
  geom(d: Drawing) {
    const h = this.host;
    const xa = h.x(d.a.t), ya = h.y(d.a.p);
    const xb = d.b ? h.x(d.b.t) : null, yb = d.b ? h.y(d.b.p) : null;
    return { xa, ya, xb, yb };
  }

  /** The handles of a drawing (Chart Studio's drawingHandles; a horizontal line has none, it is moved whole). */
  private handles(d: Drawing): Handle[] {
    const h = this.host, g = this.geom(d), out: Handle[] = [];
    const add = (name: Part, x: number | null, y: number | null) => { if (x !== null && y !== null) out.push({ name, x, y }); };
    switch (d.kind) {
      case "hline": break;
      case "hray": case "text": add("a", g.xa, g.ya); break;
      case "brush": case "highlighter": add("body", g.xa, g.ya); break;
      case "path": (d.pts ?? []).forEach((p, i) => add(`p:${i}`, h.x(p.t), h.y(p.p))); break;
      case "channel": add("a", g.xa, g.ya); add("b", g.xb, g.yb); add("offset", g.xa, h.y(d.a.p + (d.offset ?? 0))); break;
      case "long": case "short":
        add("a", g.xa, g.ya); add("b", g.xb, g.yb); add("stop", g.xb, d.stop === undefined ? null : h.y(d.stop)); add("extent", g.xb, g.ya); break;
      default: add("a", g.xa, g.ya); add("b", g.xb, g.yb);
    }
    return out;
  }

  private hit(x: number, y: number): { id: string; part: Part } | null {
    const hr = 7 * ui.ts;
    const near = (h: Handle, r: number) => Math.hypot(x - h.x, y - h.y) <= r;
    const sel = this.selected ? this.items.find((z) => z.id === this.selected) : undefined;
    if (sel) { const h = this.handles(sel).find((z) => near(z, 10 * ui.ts)); if (h) return { id: sel.id, part: h.name }; }
    for (let i = this.items.length - 1; i >= 0; i--) {
      const d = this.items[i];
      if (d === this.path || d === this.stroke?.d) continue;
      const g = this.geom(d), s = styleOf(d), tol = Math.max(6 * ui.ts, s.width / 2 + 3);
      if (g.ya === null) continue;
      const handle = this.handles(d).find((z) => near(z, hr));
      if (handle) return { id: d.id, part: handle.name };
      const body = { id: d.id, part: "body" };
      const Y = (p: number) => this.host.y(p);
      switch (d.kind) {
        case "hline": if (Math.abs(y - g.ya) <= tol) return body; break;
        case "hray": if (g.xa !== null && x >= g.xa - tol && Math.abs(y - g.ya) <= tol) return body; break;
        case "trend": if (g.xa !== null && g.xb !== null && g.yb !== null && segDist(x, y, g.xa, g.ya, g.xb, g.yb) <= tol) return body; break;
        case "rect": {
          if (g.xa === null || g.xb === null || g.yb === null) break;
          const x0 = Math.min(g.xa, g.xb), x1 = Math.max(g.xa, g.xb), y0 = Math.min(g.ya, g.yb), y1 = Math.max(g.ya, g.yb);
          if (x >= x0 - tol && x <= x1 + tol && y >= y0 - tol && y <= y1 + tol) return body;
          break;
        }
        case "text": {
          if (g.xa === null) break;
          const b = noteBox(d);
          if (x >= g.xa && x <= g.xa + b.w && y >= g.ya - b.h / 2 && y <= g.ya + b.h / 2) return body;
          break;
        }
        case "path": case "brush": case "highlighter": {
          const pts = (d.pts ?? []).map((p) => [this.host.x(p.t), Y(p.p)] as const);
          const t2 = d.kind === "highlighter" ? Math.max(tol, s.width * 3) : tol;
          for (let k = 1; k < pts.length; k++) {
            const [ax, ay] = pts[k - 1], [bx, by] = pts[k];
            if (ax !== null && ay !== null && bx !== null && by !== null && segDist(x, y, ax, ay, bx, by) <= t2) return body;
          }
          break;
        }
        case "fib": {
          if (g.xa === null || g.xb === null) break;
          if (x >= Math.min(g.xa, g.xb) - tol && x <= Math.max(g.xa, g.xb) + tol
            && fibonacciLevels(s).some((level) => { const ly = Y(fibonacciPrice(d, level)); return ly !== null && Math.abs(y - ly) <= tol; })) return body;
          break;
        }
        case "channel": {
          if (g.xa === null || g.xb === null || g.yb === null) break;
          const sa = Y(d.a.p + d.offset!), sb = Y(d.b!.p + d.offset!);
          if (sa === null || sb === null) break;
          const d1 = segDist(x, y, g.xa, g.ya, g.xb, g.yb), d2 = segDist(x, y, g.xa, sa, g.xb, sb);
          if (d1 <= tol || d2 <= tol || (x >= Math.min(g.xa, g.xb) && x <= Math.max(g.xa, g.xb) && d1 + d2 <= Math.abs(sa - g.ya) + 2)) return body;
          break;
        }
        case "circle": {
          if (g.xa === null || g.xb === null || g.yb === null) break;
          const radius = Math.hypot(g.xb - g.xa, g.yb - g.ya), dist = Math.hypot(x - g.xa, y - g.ya);
          if (Math.abs(dist - radius) <= tol || (s.fillOpacity > 0 && dist <= radius)) return body;
          break;
        }
        case "ellipse": {
          if (g.xa === null || g.xb === null || g.yb === null) break;
          const rx = Math.abs(g.xb - g.xa) / 2, ry = Math.abs(g.yb - g.ya) / 2;
          const dist = Math.hypot((x - (g.xa + g.xb) / 2) / (rx || 1), (y - (g.ya + g.yb) / 2) / (ry || 1));
          if (Math.abs(dist - 1) <= tol / Math.max(1, Math.min(rx, ry)) || (s.fillOpacity > 0 && dist <= 1)) return body;
          break;
        }
        case "range": case "long": case "short": {
          if (g.xa === null || g.xb === null || g.yb === null) break;
          const sy = d.stop !== undefined ? Y(d.stop) : null;
          const ys = [g.ya, g.yb, ...(sy !== null ? [sy] : [])], m = 6 * ui.ts;
          if (x >= Math.min(g.xa, g.xb) - m && x <= Math.max(g.xa, g.xb) + m && y >= Math.min(...ys) - m && y <= Math.max(...ys) + m) return body;
          break;
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- drawing
  draw(target: CanvasRenderingTarget2D) {
    if (!this.items.length) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const W = mediaSize.width, H = mediaSize.height, k = ui.ts;
      const Y = (p: number) => this.host.y(p);
      const line = (x0: number, y0: number, x1: number, y1: number) => { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };
      const fillA = (color: string, alpha: number, paint: () => void) => {
        if (alpha <= 0) return;
        ctx.save(); ctx.globalAlpha = alpha; ctx.fillStyle = color; paint(); ctx.restore();
      };
      const font = `${Math.round(11 * k)}px Inter, "Segoe UI", system-ui, sans-serif`;
      const labelWidth = (text: string) => { ctx.font = font; return ctx.measureText(text).width + 12 * k; };
      /** Chart Studio's label: text on a box of the chart's background, kept inside the pane. */
      const label = (text: string, x: number, y: number, color: string) => {
        ctx.save();
        ctx.globalAlpha = 1; ctx.setLineDash([]);
        ctx.font = font; ctx.textBaseline = "middle"; ctx.textAlign = "left";
        const w = ctx.measureText(text).width + 12 * k;
        x = Math.max(4, Math.min(x, W - w - 4));
        ctx.fillStyle = LABEL_BG; ctx.fillRect(x, y - 10 * k, w, 20 * k);
        ctx.fillStyle = color; ctx.fillText(text, x + 6 * k, y);
        ctx.restore();
      };
      ctx.save();
      for (const d of this.items) {
        const g = this.geom(d), sel = d.id === this.selected, s = styleOf(d);
        if (g.ya === null) continue;
        const two = g.xa !== null && g.xb !== null && g.yb !== null;
        const xa = g.xa!, ya = g.ya, xb = g.xb!, yb = g.yb!;
        const hasStroke = s.width > 0;
        ctx.strokeStyle = s.color;
        ctx.lineWidth = Math.max(1, s.width);
        ctx.globalAlpha = 1; // (lines and borders are always fully opaque)
        setDash(ctx, s.dash, s.width);
        ctx.beginPath();
        switch (d.kind) {
          case "hline": ctx.moveTo(0, g.ya); ctx.lineTo(W, g.ya); ctx.stroke(); this.priceTag(ctx, W, g.ya, d, s); break;
          case "hray": if (g.xa === null) break; ctx.moveTo(g.xa, g.ya); ctx.lineTo(W, g.ya); ctx.stroke(); this.priceTag(ctx, W, g.ya, d, s); break;
          case "trend": if (!two) break; ctx.moveTo(xa, ya); ctx.lineTo(xb, yb); ctx.stroke(); break;
          case "rect": {
            if (!two) break;
            const x0 = Math.min(xa, xb), y0 = Math.min(ya, yb), w = Math.abs(xb - xa), h = Math.abs(yb - ya);
            if (s.fillOpacity > 0) { ctx.globalAlpha = s.fillOpacity; ctx.fillStyle = s.fill; ctx.fillRect(x0, y0, w, h); }
            ctx.globalAlpha = 1;
            if (s.dash !== "none") ctx.strokeRect(x0, y0, w, h);
            else if (sel) { ctx.save(); ctx.globalAlpha = 0.6; ctx.lineWidth = 1; ctx.strokeStyle = "#58a6ff"; ctx.setLineDash([3, 3]); ctx.strokeRect(x0, y0, w, h); ctx.restore(); }
            if (s.midline) { ctx.setLineDash([5, 4]); line(x0, y0 + h / 2, x0 + w, y0 + h / 2); }
            break;
          }
          case "text": {
            if (g.xa === null) break;
            const b = noteBox(d);
            ctx.globalAlpha = 1;
            ctx.setLineDash([]);
            ctx.fillStyle = "rgba(13,17,23,0.85)";
            ctx.strokeStyle = sel ? "#58a6ff" : "rgba(230,237,243,0.35)";
            ctx.lineWidth = Math.max(1, k);
            ctx.beginPath();
            ctx.roundRect(g.xa, g.ya - b.h / 2, b.w, b.h, 4 * k);
            ctx.fill(); ctx.stroke();
            ctx.fillStyle = s.color;
            ctx.font = b.font;
            ctx.textBaseline = "middle";
            ctx.textAlign = "left";
            ctx.fillText(d.text ?? "", g.xa + 6 * k, g.ya + 0.5);
            break;
          }
          case "path": case "brush": case "highlighter": {
            if (!hasStroke || !d.pts) break;
            const pts = d.pts.map((p) => [this.host.x(p.t), Y(p.p)] as const).filter((q): q is readonly [number, number] => q[0] !== null && q[1] !== null);
            if (pts.length < 2) break;
            ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
            if (d.kind === "highlighter") { ctx.globalAlpha = Math.max(0.1, s.fillOpacity); ctx.lineWidth = s.width * 4 + 6; ctx.setLineDash([]); }
            ctx.beginPath();
            pts.forEach(([px, py], i) => { if (!i) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
            ctx.stroke();
            if (d.kind === "path") { // arrow head at the end
              const [ex, ey] = pts[pts.length - 1];
              let prev: readonly [number, number] | undefined;
              for (let i = pts.length - 2; i >= 0; i--) if (pts[i][0] !== ex || pts[i][1] !== ey) { prev = pts[i]; break; }
              if (prev) {
                const angle = Math.atan2(ey - prev[1], ex - prev[0]), size = Math.max(8, s.width * 3 + 4);
                ctx.setLineDash([]); ctx.beginPath();
                ctx.moveTo(ex - size * Math.cos(angle - Math.PI / 6), ey - size * Math.sin(angle - Math.PI / 6));
                ctx.lineTo(ex, ey);
                ctx.lineTo(ex - size * Math.cos(angle + Math.PI / 6), ey - size * Math.sin(angle + Math.PI / 6));
                ctx.stroke();
              }
            }
            ctx.restore();
            break;
          }
          case "circle": case "ellipse": {
            if (!two) break;
            const shape = () => {
              ctx.beginPath();
              if (d.kind === "circle") ctx.arc(xa, ya, Math.hypot(xb - xa, yb - ya), 0, Math.PI * 2);
              else ctx.ellipse((xa + xb) / 2, (ya + yb) / 2, Math.abs(xb - xa) / 2, Math.abs(yb - ya) / 2, 0, 0, Math.PI * 2);
            };
            fillA(s.color, s.fillOpacity, () => { shape(); ctx.fill(); });
            if (hasStroke) { shape(); ctx.stroke(); }
            break;
          }
          case "fib": {
            if (!two) break;
            const levels = fibonacciLevels(s).map((level) => ({ y: Y(fibonacciPrice(d, level)), text: `${level} (${this.fmt(fibonacciPrice(d, level))})` }));
            const left = Math.min(xa, xb), right = Math.max(xa, xb);
            const textWidth = Math.max(0, ...levels.map((l) => labelWidth(l.text) - 12 * k));
            const labelX = Math.max(4, Math.min(right + 2, W - textWidth - 16 * k));
            const lineEnd = Math.min(right, labelX - 2);
            for (const { text, y } of levels) {
              if (y === null) continue;
              if (hasStroke && lineEnd > left) line(left, y, lineEnd, y);
              label(text, labelX, y, s.color);
            }
            break;
          }
          case "channel": {
            if (!two || d.offset === undefined) break;
            const sa = Y(d.a.p + d.offset), sb = Y(d.b!.p + d.offset);
            if (sa === null || sb === null) break;
            fillA(s.color, s.fillOpacity, () => { ctx.beginPath(); ctx.moveTo(xa, ya); ctx.lineTo(xb, yb); ctx.lineTo(xb, sb); ctx.lineTo(xa, sa); ctx.closePath(); ctx.fill(); });
            if (hasStroke) { line(xa, ya, xb, yb); line(xa, sa, xb, sb); }
            if (s.midline) { ctx.setLineDash([5, 4]); line(xa, (ya + sa) / 2, xb, (yb + sb) / 2); }
            break;
          }
          case "range": {
            if (!two) break;
            const x = Math.min(xa, xb), width = Math.max(2, Math.abs(xb - xa)), middle = x + width / 2;
            fillA(s.color, s.fillOpacity, () => ctx.fillRect(x, Math.min(ya, yb), width, Math.abs(yb - ya)));
            if (hasStroke) {
              line(x, ya, x + width, ya);
              line(x, yb, x + width, yb);
              line(middle, ya, middle, yb);
              if (Math.abs(yb - ya) > 2) {
                const arrowY = yb + (yb < ya ? 7 : -7);
                line(middle - 7, arrowY, middle, yb);
                line(middle + 7, arrowY, middle, yb);
              }
            }
            const value = priceRangeLabel(d, this.fmt);
            const y = yb + (yb <= ya ? -18 : 18) * k;
            label(value, middle - labelWidth(value) / 2, Math.max(14 * k, Math.min(y, H - 14 * k)), s.color);
            break;
          }
          case "long": case "short": {
            if (!two || d.stop === undefined) break;
            const stopY = Y(d.stop);
            if (stopY === null) break;
            const x = Math.min(xa, xb), width = Math.abs(xb - xa);
            fillA(BULL, s.fillOpacity, () => ctx.fillRect(x, Math.min(ya, yb), width, Math.abs(ya - yb)));
            fillA(BEAR, s.fillOpacity, () => ctx.fillRect(x, Math.min(ya, stopY), width, Math.abs(ya - stopY)));
            if (hasStroke) {
              ctx.strokeStyle = BULL; line(x, yb, x + width, yb);
              ctx.strokeStyle = BEAR; line(x, stopY, x + width, stopY);
              ctx.strokeStyle = s.color; line(x, ya, x + width, ya);
            }
            const entry = d.a.p, risk = Math.abs(entry - d.stop), reward = Math.abs(d.b!.p - entry);
            label(`TP ${this.fmt(d.b!.p)} · ${(reward / entry * 100).toFixed(2)}%`, x, yb - 14 * k, BULL);
            label(`${d.kind.toUpperCase()} · R/R ${(reward / risk).toFixed(2)}`, x, ya - 14 * k, s.color);
            label(`SL ${this.fmt(d.stop)} · ${(risk / entry * 100).toFixed(2)}%`, x, stopY + 14 * k, BEAR);
            break;
          }
        }
        if (sel) { // handles
          ctx.globalAlpha = 1;
          ctx.setLineDash([]);
          ctx.lineWidth = 1.5 * k;
          ctx.fillStyle = "#0d1117";
          ctx.strokeStyle = s.color;
          for (const h of this.handles(d)) { ctx.beginPath(); ctx.arc(h.x, h.y, 4.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
          if (d.kind === "hline") { ctx.beginPath(); ctx.arc(W / 2, g.ya, 4.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
        }
      }
      ctx.restore();
    });
  }

  private priceTag(ctx: CanvasRenderingContext2D, W: number, y: number, d: Drawing, s: Style) {
    const k = ui.ts, fs = Math.round(10.5 * k), text = this.fmt(d.a.p);
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.font = `600 ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
    const w = ctx.measureText(text).width + 8 * k, h = 16 * k;
    ctx.fillStyle = s.color;
    ctx.fillRect(W - w - 2, y - h / 2, w, h);
    ctx.fillStyle = readableOn(s.color);
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(text, W - 6 * k, y + 0.5);
    ctx.restore();
  }

  fmt: (p: number) => string = (p) => p.toFixed(2);
}

function setDash(ctx: CanvasRenderingContext2D, dash: Dash, w: number) {
  ctx.lineCap = dash === "dotted" ? "round" : "butt";
  ctx.setLineDash(dash === "dashed" ? [4 * w + 2, 3 * w + 1] : dash === "dotted" ? [0.01, 2 * w + 2] : []);
}

/** Dark text on light colours, light text on dark ones (price tags). */
function readableOn(hex: string) {
  const n = parseInt(hex.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 140 ? "#0d1117" : "#f0f6fc";
}

/** A note's box: its font and size on screen (the font follows the note's size and the app's text size). */
function noteBox(d: Drawing) {
  const s = styleOf(d), k = ui.ts, fs = Math.round(s.size * k);
  const font = `${s.bold ? 700 : 400} ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
  measure ??= document.createElement("canvas").getContext("2d");
  measure!.font = font;
  return { font, w: measure!.measureText(d.text ?? "").width + 12 * k, h: fs + 8 * k };
}
let measure: CanvasRenderingContext2D | null = null;

// ---------------------------------------------------------------- the style bar of the selected drawing
const FILL_OPACITY = [0, 0.06, 0.12, 0.2, 0.3, 0.5, 0.7];
const FILL_STEPS = [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5]; // (Chart Studio's fill: 0 to 50 %)
const SIZES = [10, 12, 14, 16, 20, 24, 32];
const pct = (v: number) => `${Math.round(v * 100)}%`;
/** the Chart Studio tools that fill with their colour */
const FILLED = new Set<Kind>(["channel", "circle", "ellipse", "range", "long", "short"]);

class StyleBar {
  private el: HTMLDivElement;
  private shownFor: Drawing | null = null;

  constructor(wrap: HTMLElement, private apply: (patch: Partial<Style>) => void) {
    this.el = document.createElement("div");
    this.el.className = "draw-style hidden";
    this.el.id = "draw-style";
    // (clicks and keys in the bar must not reach the chart)
    for (const ev of ["pointerdown", "mousedown", "wheel", "dblclick"]) this.el.addEventListener(ev, (e) => e.stopPropagation());
    wrap.appendChild(this.el);
  }

  show(d: Drawing | null) {
    if (!d) { this.el.classList.add("hidden"); this.shownFor = null; return; }
    const s = styleOf(d);
    if (this.shownFor !== d || this.el.dataset.kind !== d.kind) this.build(d.kind);
    this.shownFor = d;
    this.el.classList.remove("hidden");
    const set = (name: string, v: string) => { const e = this.el.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-k="${name}"]`); if (e && document.activeElement !== e) e.value = v; };
    set("color", s.color); set("width", String(s.width)); set("dash", s.dash);
    set("fill", s.fill); set("fillOpacity", String(s.fillOpacity)); set("size", String(s.size));
    this.el.querySelector('[data-k="bold"]')?.classList.toggle("active", s.bold);
    this.el.querySelector('[data-k="midline"]')?.classList.toggle("active", s.midline);
    const levels = fibonacciLevels(s);
    for (const c of this.el.querySelectorAll<HTMLInputElement>("[data-fib]")) c.checked = levels.includes(Number(c.dataset.fib));
  }

  private build(kind: Kind) {
    const sel = (k: string, title: string, opts: [string, string][]) =>
      `<select data-k="${k}" title="${title}">${opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select>`;
    const color = (k: string, title: string) => `<input type="color" data-k="${k}" title="${title}" />`;
    const label = (t: string) => `<span class="ds-label">${t}</span>`;
    const widths = sel("width", "Thickness", [1, 2, 3, 4].map((w) => [String(w), `${w} px`]));
    const dashes: [string, string][] = [["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]];
    const midline = `<button class="btn small ds-toggle" data-k="midline" title="Dashed line through the middle">Midline</button>`;
    let html = "";
    if (kind === "rect") {
      html = label("Border") + color("color", "Border colour") + widths + sel("dash", "Border style", [...dashes, ["none", "No border"]]) +
        label("Fill") + color("fill", "Fill colour") + sel("fillOpacity", "Fill opacity", FILL_OPACITY.map((v) => [String(v), v ? pct(v) : "None"])) + midline;
    } else if (kind === "text") {
      html = color("color", "Text colour") + sel("size", "Font size", SIZES.map((v) => [String(v), `${v} px`])) +
        `<button class="btn small ds-bold" data-k="bold" title="Bold">B</button>`;
    } else if (kind === "trend" || kind === "hline" || kind === "hray") {
      html = color("color", "Colour") + widths + sel("dash", "Line style", dashes);
    } else { // the Chart Studio tools: thickness 0 to 5 px (0: no line), fill with the line colour
      const freehand = FREEHAND.has(kind);
      const ws: [string, string][] = [0, 1, 2, 3, 4, 5].filter((w) => w > 0 || !freehand).map((w) => [String(w), w ? `${w} px` : "No line"]);
      html = color("color", "Colour") + sel("width", "Thickness", ws);
      if (kind !== "highlighter") html += sel("dash", "Line style", dashes);
      if (FILLED.has(kind)) html += label("Fill") + sel("fillOpacity", "Fill opacity", FILL_STEPS.map((v) => [String(v), v ? pct(v) : "None"]));
      if (kind === "highlighter") html += label("Opacity") + sel("fillOpacity", "Opacity", FILL_STEPS.slice(2).map((v) => [String(v), pct(v)]));
      if (kind === "channel") html += midline;
      if (kind === "fib") {
        html += `<span class="ds-fib-wrap"><button class="btn small" data-fib-open title="Levels to show (0 and 1 always)">Levels</button>` +
          `<div class="ds-fib hidden">${FIB_LEVELS.map((l) => `<label${l === 0 || l === 1 ? ' title="Always shown"' : ""}>` +
            `<input type="checkbox" data-fib="${l}"${l === 0 || l === 1 ? " disabled" : ""} /> ${l}</label>`).join("")}</div></span>`;
      }
    }
    this.el.innerHTML = html;
    this.el.dataset.kind = kind;
    for (const e of this.el.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-k]")) {
      const k = e.dataset.k as keyof Style;
      if (k === "bold" || k === "midline") { e.addEventListener("click", () => { e.blur(); this.apply({ [k]: !(this.shownFor && styleOf(this.shownFor)[k]) }); }); continue; }
      const read = () => (k === "color" || k === "fill" || k === "dash" ? e.value : Number(e.value));
      e.addEventListener(e.type === "color" ? "input" : "change", () => { this.apply({ [k]: read() } as Partial<Style>); if (e.tagName === "SELECT") e.blur(); });
    }
    const pop = this.el.querySelector<HTMLDivElement>(".ds-fib");
    if (pop) {
      const open = this.el.querySelector<HTMLButtonElement>("[data-fib-open]")!;
      open.addEventListener("click", () => { open.blur(); pop.classList.toggle("hidden"); open.classList.toggle("active", !pop.classList.contains("hidden")); });
      for (const c of pop.querySelectorAll<HTMLInputElement>("[data-fib]")) {
        c.addEventListener("change", () => {
          const chosen = [...pop.querySelectorAll<HTMLInputElement>("[data-fib]:checked")].map((z) => Number(z.dataset.fib));
          this.apply({ fibLevels: fibonacciLevels({ fibLevels: chosen }) });
        });
      }
    }
  }
}

class DrawPrimitive implements ISeriesPrimitive<Time> {
  private req: (() => void) | null = null;
  private view: IPrimitivePaneView;
  constructor(owner: Drawings) {
    const renderer: IPrimitivePaneRenderer = { draw: (t) => owner.draw(t) };
    this.view = { zOrder: () => "top", renderer: () => renderer };
  }
  attached(p: { requestUpdate: () => void }) { this.req = p.requestUpdate; }
  detached() { this.req = null; }
  paneViews() { return [this.view]; }
  requestUpdate() { this.req?.(); }
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
