/**
 * Values a source does not give are "not available", never zero (no server needed):  node tests/unavailable.test.mjs
 * 1) candles without buy/sell split, quote volume or trade count: those candles are marked, their CVD is not carried
 *    across, and VWAP over any window that includes them is null
 * 2) candles that have everything (Binance's) behave as before: nothing marked, VWAP known
 */
import { CandleView, Engine, FeedCursor, SLICE, VwapView, emptyCandles, minutesFeed } from "../src/engine.ts";

let fails = 0, checks = 0;
const check = (ok, text) => { checks++; if (!ok) { fails++; console.log(`  FAIL ${text}`); } };

const base = Date.UTC(2026, 11, 1) / 1000;
const dp = 1, dq = 3;
/** n minutes from minute m0: price 100.0 + i (units of 0.1), volume 2.000, buy 1.500 when the split is known. */
function minutes(m0, n, full) {
  const t = [], o = [], h = [], l = [], c = [], v = [], bv = [], qv = [], cnt = [];
  for (let i = 0; i < n; i++) {
    const p = 1000 + (m0 + i) * 10;
    t.push(base + (m0 + i) * 60); o.push(p); h.push(p + 5); l.push(p - 5); c.push(p + 2);
    v.push(2000); bv.push(1500); qv.push((p / 10) * 2); cnt.push(7);
  }
  return { t, o, h, l, c, v, bv: full ? bv : null, qv: full ? qv : null, n: full ? cnt : null };
}

function play(feeds) {
  const e = new Engine({ base, dp, dq, strengths: { low: 0.05 }, floorPct: 0.1 });
  let until = base;
  for (const f of feeds) { until = f.ts[f.ts.length - 1] + 60; new FeedCursor(f).playUntil(e, until); }
  const cv = new CandleView(e, 60, "none", emptyCandles()); cv.update();
  const sess = new VwapView(e, 60, "session", 0, { t: [], vwap: [], sd: [], full_from: 0 }, null); sess.update(cv.out.t, 0);
  const roll = new VwapView(e, 60, "rolling", 300, { t: [], vwap: [], sd: [], full_from: 0 }, null); roll.update(cv.out.t, 0);
  return { e, c: cv.out, sess: sess.out, roll: roll.out };
}

// 1) five Binance-style minutes, five without split / quote volume / count, then ten Binance-style minutes again
const head = minutesFeed(minutes(0, 5, true)), bare = minutesFeed(minutes(5, 5, false)), full = minutesFeed(minutes(10, 10, true));
check(bare.flag[0] === (SLICE.CANDLE | SLICE.NO_SPLIT | SLICE.NO_QUOTE | SLICE.NO_COUNT), `bare minute flags ${bare.flag[0]}`);
check(full.flag[0] === SLICE.CANDLE, `Binance-style minute flags ${full.flag[0]}`);
const a = play([head, bare, full]);
check(a.c.t.length === 20, `20 candles, got ${a.c.t.length}`);
const marked = (arr) => arr.map((x, i) => (i >= 5 && i < 10 ? x === 1 : x === 0)).every(Boolean);
check(marked(a.c.nosplit), `no-split marks ${a.c.nosplit}`);
check(marked(a.c.nocount), `no-count marks ${a.c.nocount}`);
check(a.c.v[5] === 2, `volume stays known without a split: ${a.c.v[5]}`);
const d = (1500 - 500) / 1000;
check(a.c.cvd_c[4] === 5 * d, `CVD before the gap: ${a.c.cvd_c[4]}`);
check(a.c.cvd_o[10] === 0 && a.c.cvd_c[10] === d && a.c.cvd_c[19] === 10 * d,
  `CVD starts again after the gap: open ${a.c.cvd_o[10]}, closes ${a.c.cvd_c[10]} … ${a.c.cvd_c[19]}`);
const sessKnown = a.sess.vwap.map((x) => Number(x !== null)).join("");
check(sessKnown === "11111000000000000000", `session VWAP known before the gap, unknown for the rest of the day: ${sessKnown}`);
const rollKnown = a.roll.vwap.map((x) => Number(x !== null)).join("");
// a rolling 5-minute window at candle k covers (k*60+59-300, k*60+59]: free of the bare minutes 5-9 from candle 14 on
check(rollKnown === "11111000000000111111", `rolling VWAP unknown while the window holds the gap: ${rollKnown}`);
const k = 19, mean = [15, 16, 17, 18, 19].reduce((s, m) => s + 100 + m, 0) / 5;
check(Math.abs(a.roll.vwap[k] - mean) < 1e-9, `rolling VWAP at candle 19 = ${a.roll.vwap[k]}, expected ${mean}`);
check(a.roll.sd.every((x) => x === null), "no VWAP bands over candle-only time");

// 2) all Binance-style: nothing marked, VWAP known
const b = play([minutesFeed(minutes(0, 20, true))]);
check(b.c.nosplit.every((x) => x === 0) && b.c.nocount.every((x) => x === 0), "Binance-style minutes: nothing marked");
check(b.sess.vwap.every((x) => x !== null), "Binance-style minutes: session VWAP known");
check(b.c.cvd_c[19] === 20 * d, `Binance-style minutes: CVD runs on (${b.c.cvd_c[19]})`);

console.log(`\n${checks} checks, ${fails} failures`);
process.exit(fails ? 1 : 0);
