/**
 * The symbol picker: a searchable list of every instrument of every provider (server/instruments.py), with filters for
 * kind and exchange, the last few picked on top, and an exchange badge on each entry.
 *
 * The hidden <select id="symbol"> stays the source of truth: picking sets its value and fires "change", so everything
 * that reads or watches it (main.ts, the browser tests) works as before.
 */
import type { Meta, SymbolInfo } from "./api";

const RECENT_KEY = "strix.recentSymbols";
const MAX_ROWS = 150;
type Kind = "all" | SymbolInfo["kind"];

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** "Binance", "Hyperliquid", "Hyperliquid · XYZ" (a HIP-3 market names its dex). */
export function badgeText(meta: Meta, s: SymbolInfo): string {
  const short = meta.providers[s.provider]?.short ?? s.provider;
  const dex = s.kind === "hip3" && s.symbol.includes(":") ? s.symbol.split(":")[0].toUpperCase() : "";
  return dex ? `${short} · ${dex}` : short;
}

/** The exchange badge, as HTML (also used in the chart legend). */
export function badgeHtml(meta: Meta, s: SymbolInfo): string {
  return `<span class="xbadge xb-${esc(s.provider)}" title="${esc(s.venue)}">${esc(badgeText(meta, s))}</span>`;
}

const fmtUsd = (v: number | null) =>
  v === null ? "" : v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(0)}K` : `$${v.toFixed(0)}`;

export class SymbolPicker {
  private input: HTMLInputElement;
  private list: HTMLElement;
  private kind: Kind = "all";
  private provider = "all";
  private shown: SymbolInfo[] = [];
  private active = 0;

  constructor(private meta: Meta, private select: HTMLSelectElement, private btn: HTMLButtonElement, private pop: HTMLElement) {
    const kinds = new Set(Object.values(meta.symbols).map((s) => s.kind));
    const kindBtn = (k: Kind, label: string) => (k === "all" || kinds.has(k as SymbolInfo["kind"]) ? `<button class="btn" data-kind="${k}">${label}</button>` : "");
    pop.innerHTML =
      `<input class="sym-search" type="text" placeholder="Search: BTC, GOLD, QQQ, xyz:…" aria-label="Search symbols" ` +
      `role="combobox" aria-expanded="true" aria-controls="sym-list" autocomplete="off" spellcheck="false" />` +
      `<div class="sym-filters"><div class="seg" id="sym-kind">${kindBtn("all", "All")}${kindBtn("crypto", "Crypto")}` +
      `${kindBtn("tradfi", "TradFi proxies")}${kindBtn("hip3", "HIP-3")}</div>` +
      `<div class="seg" id="sym-prov"><button class="btn" data-prov="all">All</button>` +
      Object.entries(meta.providers).map(([id, p]) => `<button class="btn" data-prov="${esc(id)}">${esc(p.short)}</button>`).join("") +
      `</div></div><div class="sym-list" id="sym-list" role="listbox" aria-label="Symbols"></div>` +
      `<div class="pop-note sym-foot">Proxies (TradFi, HIP-3) follow a price feed: not CME, Nasdaq or exchange data for the underlying.</div>`;
    this.input = pop.querySelector(".sym-search")!;
    this.list = pop.querySelector(".sym-list")!;

    btn.onclick = (e) => { e.stopPropagation(); this.pop.classList.contains("hidden") ? this.open() : this.close(); };
    this.input.oninput = () => { this.active = 0; this.render(); };
    this.input.onkeydown = (e) => this.key(e);
    for (const b of pop.querySelectorAll<HTMLButtonElement>("[data-kind]")) b.onclick = () => { this.kind = b.dataset.kind as Kind; this.active = 0; this.render(); this.input.focus(); };
    for (const b of pop.querySelectorAll<HTMLButtonElement>("[data-prov]")) b.onclick = () => { this.provider = b.dataset.prov!; this.active = 0; this.render(); this.input.focus(); };
    this.list.onclick = (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-key]");
      if (row) this.choose(row.dataset.key!);
    };
    this.list.onmousemove = (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
      if (row && Number(row.dataset.i) !== this.active) { this.active = Number(row.dataset.i); this.mark(); }
    };
    this.sync();
  }

  /** The button shows the instrument the select holds (call after code changes the select). */
  sync() {
    const s = this.meta.symbols[this.select.value];
    this.btn.innerHTML = s
      ? `<span class="sym-cur">${esc(s.display)}</span>${badgeHtml(this.meta, s)}${s.is_proxy ? '<span class="ptag">proxy</span>' : ""}<span class="sym-caret">&#9662;</span>`
      : "Choose a symbol";
    this.btn.title = s ? `${s.display} · ${s.venue}${s.is_proxy ? " · proxy perpetual" : ""}. Click to choose another (or press /)` : "";
  }

  open() {
    for (const p of document.querySelectorAll(".popover:not(.lv-panel)")) p.classList.add("hidden");
    this.pop.classList.remove("hidden");
    this.btn.setAttribute("aria-expanded", "true");
    this.input.value = "";
    this.active = 0;
    this.render();
    this.input.focus();
  }

  close() {
    this.pop.classList.add("hidden");
    this.btn.setAttribute("aria-expanded", "false");
  }

  private recent(): string[] {
    try { return (JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as string[]).filter((k) => this.meta.symbols[k]); } catch { return []; }
  }

  private choose(key: string) {
    localStorage.setItem(RECENT_KEY, JSON.stringify([key, ...this.recent().filter((k) => k !== key)].slice(0, 6)));
    this.close();
    if (this.select.value !== key) {
      this.select.value = key;
      this.select.dispatchEvent(new Event("change"));
    }
    this.sync();
    this.btn.focus();
  }

  private key(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      this.active = Math.max(0, Math.min(this.shown.length - 1, this.active + (e.key === "ArrowDown" ? 1 : -1)));
      this.mark();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const s = this.shown[this.active];
      if (s) this.choose(s.key);
    } else if (e.key === "Escape") {
      e.preventDefault();
      this.close();
      this.btn.focus();
    }
  }

  /** Matches, best first: exact name, name starts with, name contains, venue contains; then by 24 h volume. */
  private matches(): SymbolInfo[] {
    const q = this.input.value.trim().toLowerCase();
    const all = Object.values(this.meta.symbols).filter((s) =>
      (this.kind === "all" || s.kind === this.kind) && (this.provider === "all" || s.provider === this.provider));
    if (!q) {
      const rec = this.recent().map((k) => this.meta.symbols[k]).filter((s) => all.includes(s));
      const rest = all.filter((s) => !rec.includes(s)).sort((a, b) => (b.volume_24h ?? 0) - (a.volume_24h ?? 0));
      return [...rec, ...rest];
    }
    const score = (s: SymbolInfo) => {
      const name = s.symbol.toLowerCase(), bare = name.includes(":") ? name.split(":")[1] : name;
      if (name === q || bare === q) return 0;
      if (name.startsWith(q) || bare.startsWith(q)) return 1;
      if (name.includes(q)) return 2;
      if (s.venue.toLowerCase().includes(q) || s.underlying.toLowerCase() === q) return 3;
      return -1;
    };
    return all.map((s) => [score(s), s] as const).filter(([k]) => k >= 0)
      .sort((a, b) => a[0] - b[0] || (b[1].volume_24h ?? 0) - (a[1].volume_24h ?? 0)).map(([, s]) => s);
  }

  private render() {
    for (const b of this.pop.querySelectorAll<HTMLButtonElement>("[data-kind]")) b.classList.toggle("active", b.dataset.kind === this.kind);
    for (const b of this.pop.querySelectorAll<HTMLButtonElement>("[data-prov]")) b.classList.toggle("active", b.dataset.prov === this.provider);
    const found = this.matches();
    this.shown = found.slice(0, MAX_ROWS);
    const rec = new Set(this.input.value.trim() ? [] : this.recent());
    const cur = this.select.value;
    this.list.innerHTML = this.shown.length
      ? this.shown.map((s, i) =>
        `<div class="sym-row${s.key === cur ? " current" : ""}" role="option" id="sym-opt-${i}" data-i="${i}" data-key="${esc(s.key)}" aria-selected="false">` +
        `<span class="sym-name">${esc(s.display)}</span>${badgeHtml(this.meta, s)}` +
        `${s.is_proxy ? '<span class="ptag">proxy</span>' : ""}${rec.has(s.key) ? '<span class="rtag">recent</span>' : ""}` +
        `<span class="sym-vol" title="24 h traded value">${fmtUsd(s.volume_24h)}</span></div>`).join("") +
        (found.length > MAX_ROWS ? `<div class="sym-more">${found.length - MAX_ROWS} more: type to narrow down</div>` : "")
      : `<div class="sym-more">Nothing matches "${esc(this.input.value)}"</div>`;
    this.mark();
  }

  private mark() {
    for (const r of this.list.querySelectorAll<HTMLElement>(".sym-row")) {
      const on = Number(r.dataset.i) === this.active;
      r.classList.toggle("active", on);
      r.setAttribute("aria-selected", String(on));
      if (on) { this.input.setAttribute("aria-activedescendant", r.id); r.scrollIntoView({ block: "nearest" }); }
    }
  }
}
