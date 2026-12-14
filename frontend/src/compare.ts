/**
 * Compare mode: one instrument on two exchanges (typically Binance and Hyperliquid), side by side.
 *
 * Each side is fetched from its own exchange (server/compare.py) and drawn on its own chart: nothing is merged. Below,
 * one chart lines them up in time: performance in % from the first time both have a candle (so QQQ at ~600 and XYZ100
 * at ~26,000 compare), their divergence in percentage points, the price gap when both quote the same thing, and CVD,
 * funding (per hour, so hourly and 8-hourly exchanges compare) and open interest where each exchange gives them. What
 * an exchange does not give is "n/a" with the reason, never zero. Timeframe, scrolling, zoom and the crosshair move
 * all three charts together.
 */
import { tickMark } from "./time";
import {
  CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, createChart,
  type IChartApi, type ISeriesApi, type MouseEventParams, type SeriesType, type TickMarkType, type Time, type UTCTimestamp,
} from "lightweight-charts";
import type { Meta, SymbolInfo } from "./api";
import { SymbolPicker, badgeHtml } from "./picker";

export interface Side {
  symbol: string; venue: string; tf: string;
  candles: { t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; v: number[]; bv: number[] | null; n: number[] | null };
  funding: { t: number[]; rate_h: number[]; interval_h: number } | { na: string };
  oi: { t: number[]; usd: number[]; note: string | null } | { na: string };
}

const TFS: [string, number][] = [["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600], ["4h", 14400], ["1d", 86400]];
const RANGES: [string, number][] = [["1 day", 1], ["3 days", 3], ["1 week", 7], ["1 month", 30], ["3 months", 91], ["1 year", 365]];
const MAX_BARS = 5000;
const COL = { a: "#f0b90b", b: "#50d2c1", up: "#26a69a", down: "#ef5350", grid: "#161b22", text: "#8b949e", border: "#222a35" };
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const pct = (v: number, d = 2) => `${v >= 0 ? "+" : ""}${v.toFixed(d)}%`;
const usd = (v: number) => (Math.abs(v) >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${(v / 1e3).toFixed(0)}K`);
const vol = (v: number) => (Math.abs(v) >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : Math.abs(v) >= 1e3 ? `${(v / 1e3).toFixed(2)}K` : v.toFixed(3));

/** The instrument of another provider with the same base asset (BTCUSDT <-> BTC), the most traded first; else none. */
export function suggestPartner(meta: Meta, a: SymbolInfo): string | null {
  const base = (s: SymbolInfo) => {
    const name = s.symbol.includes(":") ? s.symbol.split(":")[1] : s.symbol;
    return s.quote && name.endsWith(s.quote) && name.length > s.quote.length ? name.slice(0, -s.quote.length) : name;
  };
  const hits = Object.values(meta.symbols).filter((s) => s.provider !== a.provider && base(s) === base(a));
  hits.sort((x, y) => (y.volume_24h ?? 0) - (x.volume_24h ?? 0));
  return hits[0]?.key ?? null;
}

function chartOptions(fmtTime: (t: number) => string) {
  return {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: "#0b0e13" }, textColor: COL.text, fontSize: 11,
      fontFamily: "Inter, Segoe UI, system-ui, sans-serif", attributionLogo: true,
      panes: { separatorColor: "#222a35", separatorHoverColor: "#2f81f733", enableResize: true },
    },
    grid: { vertLines: { color: COL.grid }, horzLines: { color: COL.grid } },
    crosshair: { mode: CrosshairMode.Normal, vertLine: { color: "#3a4554", labelBackgroundColor: "#263042" }, horzLine: { color: "#3a4554", labelBackgroundColor: "#263042" } },
    rightPriceScale: { borderColor: COL.border, minimumWidth: 72 },
    timeScale: { borderColor: COL.border, timeVisible: true, secondsVisible: false, rightOffset: 4, tickMarkFormatter: (t: Time, type: TickMarkType) => tickMark(t, type) },
    localization: { timeFormatter: (t: Time) => fmtTime(t as number) },
  };
}

type Series = ISeriesApi<SeriesType>;
interface PriceChart { chart: IChartApi; candles: Series; volume: Series; legend: HTMLElement }

export class CompareView {
  private el: HTMLElement;
  private pickA: SymbolPicker;
  private pickB: SymbolPicker;
  private selA: HTMLSelectElement;
  private selB: HTMLSelectElement;
  private status: HTMLElement;
  private note: HTMLElement;
  private a: PriceChart;
  private b: PriceChart;
  private rel: IChartApi;
  private relLegends: HTMLElement[] = [];
  private s: Record<string, Series> = {};
  private tf = "1h";
  private days = 7;
  private data: [Side | null, Side | null] = [null, null];
  private errors: [string | null, string | null] = [null, null];
  private derived: { perfA: Map<number, number>; perfB: Map<number, number>; div: Map<number, number>; gap: Map<number, number> | null; ratio: number | null } | null = null;
  private syncing = false;
  private timer: number | undefined;
  private loading = 0;
  isOpen = false;

  constructor(private meta: Meta, host: HTMLElement, private fmtTime: (t: number) => string, private onClose: () => void) {
    this.el = host;
    const opts = () => [...new Set(Object.values(meta.symbols).map((s) => s.key))].map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join("");
    host.innerHTML = `
      <div class="cmp-bar">
        <span class="cmp-title">Compare</span>
        <div class="sym-picker"><button id="cmp-a-btn" class="btn sym-btn cmp-a" aria-haspopup="listbox"></button><div id="cmp-a-pop" class="popover sym-pop hidden"></div></div>
        <select id="cmp-a" class="sr-only" tabindex="-1" aria-hidden="true">${opts()}</select>
        <span class="muted">vs</span>
        <div class="sym-picker"><button id="cmp-b-btn" class="btn sym-btn cmp-b" aria-haspopup="listbox"></button><div id="cmp-b-pop" class="popover sym-pop hidden"></div></div>
        <select id="cmp-b" class="sr-only" tabindex="-1" aria-hidden="true"><option value="">Pick the other side</option>${opts()}</select>
        <button id="cmp-swap" class="btn" title="Swap the two sides">&#8644;</button>
        <div class="seg" id="cmp-tf">${TFS.map(([k]) => `<button class="btn" data-tf="${k}">${k}</button>`).join("")}</div>
        <label class="field"><span>Range</span><select id="cmp-range">${RANGES.map(([l, d]) => `<option value="${d}">${l}</option>`).join("")}</select></label>
        <button id="cmp-refresh" class="btn" title="Load again">&#8635;</button>
        <span id="cmp-status" class="cmp-status"></span>
        <span class="spacer"></span>
        <button id="cmp-close" class="btn">Close compare</button>
      </div>
      <div id="cmp-note" class="proxy-note hidden" role="note"></div>
      <div class="cmp-grid">
        <div class="cmp-cell"><div id="cmp-chart-a" class="cmp-chart"></div><div class="legend cmp-legend" id="cmp-leg-a"></div></div>
        <div class="cmp-cell"><div id="cmp-chart-b" class="cmp-chart"></div><div class="legend cmp-legend" id="cmp-leg-b"></div></div>
        <div class="cmp-cell cmp-wide"><div id="cmp-chart-rel" class="cmp-chart"></div><div id="cmp-rel-legends"></div></div>
      </div>`;
    const $ = <T extends HTMLElement>(id: string) => host.querySelector<T>(`#${id}`)!;
    this.selA = $("cmp-a"); this.selB = $("cmp-b");
    this.pickA = new SymbolPicker(meta, this.selA, $("cmp-a-btn"), $("cmp-a-pop"));
    this.pickB = new SymbolPicker(meta, this.selB, $("cmp-b-btn"), $("cmp-b-pop"));
    this.status = $("cmp-status"); this.note = $("cmp-note");
    this.selA.onchange = () => { if (!this.selB.value) this.selB.value = suggestPartner(meta, meta.symbols[this.selA.value]) ?? ""; this.pickB.sync(); this.load(); };
    this.selB.onchange = () => this.load();
    $("cmp-swap").onclick = () => { const a = this.selA.value; this.selA.value = this.selB.value || a; this.selB.value = a; this.pickA.sync(); this.pickB.sync(); this.load(); };
    for (const b of host.querySelectorAll<HTMLButtonElement>("[data-tf]")) b.onclick = () => { this.tf = b.dataset.tf!; this.fitRange(); this.load(); };
    $<HTMLSelectElement>("cmp-range").onchange = (e) => { this.days = Number((e.target as HTMLSelectElement).value); this.fitTf(); this.load(); };
    $("cmp-refresh").onclick = () => this.load();
    $("cmp-close").onclick = () => this.close();

    this.a = this.priceChart($("cmp-chart-a"), $("cmp-leg-a"), COL.a);
    this.b = this.priceChart($("cmp-chart-b"), $("cmp-leg-b"), COL.b);
    this.rel = createChart($("cmp-chart-rel"), chartOptions(fmtTime));
    const line = (pane: number, color: string, title: string) => this.rel.addSeries(LineSeries, { color, lineWidth: 2, priceLineVisible: false, lastValueVisible: true, title }, pane);
    this.s.perfA = line(0, COL.a, "A %"); this.s.perfB = line(0, COL.b, "B %");
    this.s.div = this.rel.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, 1);
    this.s.gap = line(1, "#c297ff", "gap %");
    this.s.cvdA = line(2, COL.a, "CVD A"); this.s.cvdB = line(2, COL.b, "CVD B");
    this.s.fundA = this.rel.addSeries(HistogramSeries, { color: COL.a, priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "custom", formatter: (v: number) => `${v.toFixed(4)}%`, minMove: 0.0001 } }, 3);
    this.s.fundB = this.rel.addSeries(HistogramSeries, { color: COL.b, priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "custom", formatter: (v: number) => `${v.toFixed(4)}%`, minMove: 0.0001 } }, 3);
    this.s.oiA = line(4, COL.a, "OI A"); this.s.oiB = line(4, COL.b, "OI B");
    for (const k of ["oiA", "oiB"]) this.s[k].applyOptions({ priceFormat: { type: "custom", formatter: usd, minMove: 1 } });
    for (const k of ["cvdA", "cvdB"]) this.s[k].applyOptions({ priceFormat: { type: "custom", formatter: vol, minMove: 0.001 } });
    const legends = $("cmp-rel-legends");
    for (let i = 0; i < 5; i++) {
      const d = document.createElement("div");
      d.className = "legend cmp-legend";
      legends.append(d);
      this.relLegends.push(d);
    }
    this.syncCharts();
    new ResizeObserver(() => this.layoutRelLegends()).observe($("cmp-chart-rel"));
  }

  private priceChart(el: HTMLElement, legend: HTMLElement, color: string): PriceChart {
    const chart = createChart(el, chartOptions(this.fmtTime));
    const candles = chart.addSeries(CandlestickSeries, { upColor: COL.up, downColor: COL.down, borderUpColor: COL.up, borderDownColor: COL.down, wickUpColor: COL.up, wickDownColor: COL.down, priceLineVisible: false });
    const volume = chart.addSeries(HistogramSeries, { color, priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "custom", formatter: vol, minMove: 0.001 } }, 1);
    chart.panes()[0]?.setStretchFactor(3);
    return { chart, candles, volume, legend };
  }

  // ---------------------------------------------------------------- open / close
  open(aKey: string, bKey?: string, tf?: string, days?: number) {
    this.selA.value = aKey;
    this.selB.value = bKey ?? suggestPartner(this.meta, this.meta.symbols[aKey]) ?? "";
    if (tf && TFS.some(([k]) => k === tf)) this.tf = tf;
    if (days && RANGES.some(([, d]) => d === days)) this.days = days;
    this.fitTf();
    this.pickA.sync(); this.pickB.sync();
    this.el.classList.remove("hidden");
    this.isOpen = true;
    this.load();
    clearInterval(this.timer);
    this.timer = window.setInterval(() => { if (!document.hidden) this.load(true); }, 60_000);
  }

  close() {
    this.el.classList.add("hidden");
    this.isOpen = false;
    clearInterval(this.timer);
    const p = new URLSearchParams(location.search);
    p.delete("cmp");
    history.replaceState(null, "", `${location.pathname}?${p}`);
    this.onClose();
  }

  /** A range needs at most 5000 candles: a short timeframe over a long range moves to a longer timeframe. */
  private fitTf() {
    let i = TFS.findIndex(([k]) => k === this.tf);
    while (i < TFS.length - 1 && (this.days * 86400) / TFS[i][1] > MAX_BARS) i++;
    this.tf = TFS[i][0];
  }

  private fitRange() {
    const secs = TFS.find(([k]) => k === this.tf)![1];
    const sel = this.el.querySelector<HTMLSelectElement>("#cmp-range")!;
    while ((this.days * 86400) / secs > MAX_BARS) {
      const i = RANGES.findIndex(([, d]) => d === this.days);
      this.days = RANGES[Math.max(0, i - 1)][1];
      if (i <= 0) break;
    }
    sel.value = String(this.days);
  }

  // ---------------------------------------------------------------- data
  private async load(quiet = false) {
    const keys = [this.selA.value, this.selB.value];
    for (const b of this.el.querySelectorAll<HTMLButtonElement>("[data-tf]")) b.classList.toggle("active", b.dataset.tf === this.tf);
    this.el.querySelector<HTMLSelectElement>("#cmp-range")!.value = String(this.days);
    const p = new URLSearchParams(location.search);
    p.set("cmp", [keys[0], keys[1], this.tf, String(this.days)].join("|"));
    history.replaceState(null, "", `${location.pathname}?${p}`);
    this.syncNote();
    const token = ++this.loading;
    const secs = TFS.find(([k]) => k === this.tf)![1];
    const end = (Math.floor(Date.now() / 1000 / secs) + 1) * secs * 1000;
    const start = end - this.days * 86400 * 1000;
    if (!quiet) this.status.textContent = "Loading both exchanges...";
    const get = async (key: string): Promise<Side> => {
      const r = await fetch(`/api/compare/series?${new URLSearchParams({ symbol: key, tf: this.tf, start_ms: String(start), end_ms: String(end) })}`);
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail ?? `HTTP ${r.status}`);
      return r.json();
    };
    const res = await Promise.allSettled(keys.map((k) => (k ? get(k) : Promise.reject(new Error("pick the other side")))));
    if (token !== this.loading || !this.isOpen) return;
    this.data = res.map((r) => (r.status === "fulfilled" ? r.value : null)) as [Side | null, Side | null];
    this.errors = res.map((r) => (r.status === "rejected" ? String((r.reason as Error).message) : null)) as [string | null, string | null];
    this.draw(!quiet);
    const n = this.data.map((d) => d?.candles.t.length ?? 0);
    this.status.textContent = `${this.tf} · ${n[0].toLocaleString()} and ${n[1].toLocaleString()} candles` +
      (this.errors.some(Boolean) ? ` · ${this.errors.map((e, i) => (e ? `${i ? "B" : "A"}: ${e}` : "")).filter(Boolean).join(" · ")}` : "");
  }

  private syncNote() {
    const proxies = [this.selA.value, this.selB.value].map((k) => this.meta.symbols[k]).filter((s) => s?.is_proxy);
    this.note.classList.toggle("hidden", !proxies.length);
    this.note.innerHTML = proxies.length
      ? `<b>Proxy</b> ${proxies.map((s) => esc(s.display)).join(" and ")} ${proxies.length > 1 ? "are" : "is a"} proxy perpetual${proxies.length > 1 ? "s" : ""}, priced by ${proxies.length > 1 ? "their exchanges'" : "its exchange's"} own index or oracle: not CME, Nasdaq or exchange data for the underlying. Each side comes from its own exchange; they are never merged.`
      : "";
  }

  // ---------------------------------------------------------------- drawing
  private draw(fit: boolean) {
    const [A, B] = this.data;
    this.drawPrice(this.a, A, this.errors[0]);
    this.drawPrice(this.b, B, this.errors[1]);
    const T = (t: number) => t as UTCTimestamp;
    // performance from the first time both have a candle (each side on its own candles)
    const tA = new Map(A?.candles.t.map((t, i) => [t, A.candles.c[i]]) ?? []);
    const tB = new Map(B?.candles.t.map((t, i) => [t, B.candles.c[i]]) ?? []);
    const common = [...tA.keys()].filter((t) => tB.has(t)).sort((x, y) => x - y);
    const t0 = common[0];
    const perf = (m: Map<number, number>) => {
      const base = t0 === undefined ? undefined : m.get(t0);
      const out = new Map<number, number>();
      if (base) for (const [t, c] of m) if (t >= t0) out.set(t, (c / base - 1) * 100);
      return out;
    };
    const perfA = perf(tA), perfB = perf(tB);
    const div = new Map(common.map((t) => [t, perfA.get(t)! - perfB.get(t)!]));
    const ratios = common.map((t) => tB.get(t)! / tA.get(t)!).sort((x, y) => x - y);
    const ratio = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null;
    const sameUnits = ratio !== null && ratio > 0.8 && ratio < 1.25;
    const gap = sameUnits ? new Map(common.map((t) => [t, (tB.get(t)! / tA.get(t)! - 1) * 100])) : null;
    this.derived = { perfA, perfB, div, gap, ratio };
    const toLine = (m: Map<number, number>) => [...m].sort((x, y) => x[0] - y[0]).map(([t, v]) => ({ time: T(t), value: v }));
    this.s.perfA.setData(toLine(perfA));
    this.s.perfB.setData(toLine(perfB));
    this.s.div.setData([...div].map(([t, v]) => ({ time: T(t), value: v, color: v >= 0 ? "rgba(240,185,11,0.55)" : "rgba(80,210,193,0.55)" })));
    this.s.gap.setData(gap ? toLine(gap) : []);
    // CVD of each side from its own candles (only where the exchange gives the buy/sell split)
    const cvd = (d: Side | null) => {
      if (!d?.candles.bv) return [];
      let run = 0;
      return d.candles.t.map((t, i) => { run += 2 * d.candles.bv![i] - d.candles.v[i]; return { time: T(t), value: run }; });
    };
    this.s.cvdA.setData(cvd(A)); this.s.cvdB.setData(cvd(B));
    const fund = (d: Side | null, color: string) => (d && "t" in d.funding
      ? d.funding.t.map((t, i) => ({ time: T(t), value: (d.funding as { rate_h: number[] }).rate_h[i] * 100, color })) : []);
    this.s.fundA.setData(fund(A, COL.a)); this.s.fundB.setData(fund(B, COL.b));
    const oi = (d: Side | null) => (d && "t" in d.oi ? d.oi.t.map((t, i) => ({ time: T(t), value: (d.oi as { usd: number[] }).usd[i] })) : []);
    this.s.oiA.setData(oi(A)); this.s.oiB.setData(oi(B));
    const panes = this.rel.panes();
    panes[0]?.setStretchFactor(3);
    for (let i = 1; i < panes.length; i++) panes[i].setStretchFactor(1);
    if (fit) for (const c of [this.a.chart, this.b.chart, this.rel]) c.timeScale().fitContent();
    this.legends(null);
    requestAnimationFrame(() => this.layoutRelLegends());
  }

  private drawPrice(pc: PriceChart, d: Side | null, err: string | null) {
    if (!d) {
      pc.candles.setData([]); pc.volume.setData([]);
      pc.legend.innerHTML = `<span class="na-big">${esc(err ?? "nothing loaded")}</span>`;
      return;
    }
    const c = d.candles, T = (t: number) => t as UTCTimestamp;
    pc.candles.setData(c.t.map((t, i) => ({ time: T(t), open: c.o[i], high: c.h[i], low: c.l[i], close: c.c[i] })));
    pc.volume.setData(c.t.map((t, i) => ({ time: T(t), value: c.v[i] })));
    const s = this.meta.symbols[d.symbol];
    const prec = s ? Math.max(s.precision, 0) : 2;
    pc.candles.applyOptions({ priceFormat: { type: "price", precision: prec, minMove: s?.tick ?? 0.01 } });
  }

  // ---------------------------------------------------------------- legends (at the crosshair, else the last candle)
  private legends(t: number | null) {
    const sides = [this.data[0], this.data[1]];
    const at = (d: Side | null, t: number | null) => {
      if (!d || !d.candles.t.length) return -1;
      if (t === null) return d.candles.t.length - 1;
      const i = d.candles.t.indexOf(t);
      return i;
    };
    [this.a, this.b].forEach((pc, k) => {
      const d = sides[k];
      if (!d) return;
      const s = this.meta.symbols[d.symbol];
      const i = at(d, t);
      const head = `<span class="sym" style="color:${k ? COL.b : COL.a}">${k ? "B" : "A"} · ${esc(s?.display ?? d.symbol)} · ${this.tf}</span>${s ? badgeHtml(this.meta, s) : ""}`;
      if (i < 0) { pc.legend.innerHTML = head + `<span class="muted">no candle here</span>`; return; }
      const c = d.candles, p = s?.precision ?? 2;
      pc.legend.innerHTML = head + `<span>O <b>${c.o[i].toFixed(p)}</b></span><span>H <b>${c.h[i].toFixed(p)}</b></span>` +
        `<span>L <b>${c.l[i].toFixed(p)}</b></span><span>C <b>${c.c[i].toFixed(p)}</b></span><span>Vol <b>${vol(c.v[i])}</b></span>` +
        (c.n ? `<span>Trades <b>${c.n[i].toLocaleString()}</b></span>` : `<span title="${esc(d.venue)} gives no trade count">Trades <b class="na">n/a</b></span>`);
    });
    const g = this.derived;
    const name = (k: number) => esc(this.meta.symbols[sides[k]?.symbol ?? ""]?.display ?? (k ? "B" : "A"));
    const val = (m: Map<number, number> | undefined, tt: number | null) => {
      if (!m || !m.size) return null;
      if (tt === null) { const last = Math.max(...m.keys()); return m.get(last) ?? null; }
      return m.get(tt) ?? null;
    };
    const fmtOr = (v: number | null, f: (x: number) => string, why: string) => (v === null ? `<b class="na" title="${esc(why)}">n/a</b>` : `<b>${f(v)}</b>`);
    const perfA = val(g?.perfA, t), perfB = val(g?.perfB, t);
    this.relLegends[0].innerHTML = `<span class="pane-name">Performance</span><span style="color:${COL.a}">${name(0)} ${fmtOr(perfA, pct, "no candle")}</span>` +
      `<span style="color:${COL.b}">${name(1)} ${fmtOr(perfB, pct, "no candle")}</span><span class="muted">from the first common candle</span>`;
    const dv = val(g?.div, t), gp = val(g?.gap ?? undefined, t);
    this.relLegends[1].innerHTML = `<span class="pane-name">Divergence</span><span>A − B ${fmtOr(dv, (x) => `${x >= 0 ? "+" : ""}${x.toFixed(2)} pts`, "no common candle")}</span>` +
      (g?.gap ? `<span style="color:#c297ff">price gap B/A ${fmtOr(gp, pct, "no common candle")}</span>`
        : `<span class="muted" title="The two quote different things (price ratio ≈ ${g?.ratio ? g.ratio.toFixed(1) : "?"}×): compare the % lines">price gap <b class="na">n/a</b></span>`);
    const sideNa = (k: number, what: "cvd" | "funding" | "oi") => {
      const d = sides[k];
      if (!d) return "not loaded";
      if (what === "cvd") return d.candles.bv ? null : `${d.venue} gives no buy/sell split in its candles`;
      const x = d[what];
      return "na" in x ? x.na : null;
    };
    const lastOf = (series: { time: Time; value: number }[], tt: number | null) => {
      if (!series.length) return null;
      if (tt === null) return series[series.length - 1].value;
      let lo = 0, hi = series.length - 1, best: number | null = null;
      while (lo <= hi) { const m = (lo + hi) >> 1; if ((series[m].time as number) <= tt) { best = series[m].value; lo = m + 1; } else hi = m - 1; }
      return best;
    };
    const pane = (idx: number, label: string, keyA: string, keyB: string, what: "cvd" | "funding" | "oi", f: (x: number) => string) => {
      const parts = [0, 1].map((k) => {
        const why = sideNa(k, what);
        const v = why ? null : lastOf(this.s[k ? keyB : keyA].data() as { time: Time; value: number }[], t);
        return `<span style="color:${k ? COL.b : COL.a}">${name(k)} ${why ? `<b class="na" title="${esc(why)}">n/a</b>` : fmtOr(v, f, "none yet")}</span>`;
      });
      const extra = what === "oi" ? [0, 1].map((k) => { const x = sides[k]?.oi; return x && "note" in x && x.note ? `<span class="muted">${esc(x.note)}</span>` : ""; }).join("") : "";
      this.relLegends[idx].innerHTML = `<span class="pane-name">${label}</span>${parts.join("")}${extra}`;
    };
    pane(2, "CVD", "cvdA", "cvdB", "cvd", vol);
    pane(3, "Funding per hour", "fundA", "fundB", "funding", (x) => `${x.toFixed(4)}%`);
    pane(4, "Open interest", "oiA", "oiB", "oi", usd);
  }

  private layoutRelLegends() {
    const panes = this.rel.panes();
    const top0 = this.el.querySelector("#cmp-chart-rel")!.getBoundingClientRect().top;
    this.relLegends.forEach((l, i) => {
      const el = panes[i]?.getHTMLElement();
      l.style.top = el ? `${el.getBoundingClientRect().top - top0 + 4}px` : "-999px";
    });
  }

  // ---------------------------------------------------------------- one time axis for all three
  private syncCharts() {
    const charts = [this.a.chart, this.b.chart, this.rel];
    for (const c of charts) {
      c.timeScale().subscribeVisibleTimeRangeChange((r) => {
        if (this.syncing || !r) return;
        this.syncing = true;
        for (const o of charts) if (o !== c) try { o.timeScale().setVisibleRange(r); } catch { /* nothing drawn yet */ }
        this.syncing = false;
      });
      c.subscribeCrosshairMove((p: MouseEventParams) => {
        const t = p.time === undefined ? null : (p.time as number);
        this.legends(t);
        if (this.syncing) return;
        this.syncing = true;
        for (const o of charts) {
          if (o === c) continue;
          const series = o === this.rel ? this.s.perfA : o === this.a.chart ? this.a.candles : this.b.candles;
          if (t === null) o.clearCrosshairPosition();
          else try { o.setCrosshairPosition(NaN, t as UTCTimestamp, series); } catch { /* no candle there */ }
        }
        this.syncing = false;
      });
    }
  }
}
