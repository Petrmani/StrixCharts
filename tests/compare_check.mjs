// Compare mode in the browser (Windows + Edge like book_check.mjs; real Binance and Hyperliquid). Start the app, then:
//   node tests/compare_check.mjs [app url]
import { launch, sleep } from "./standin/cdp.mjs";
const APP = process.argv[2] ?? "http://localhost:8765";
let bad = 0;
const check = (ok, text) => { console.log(`${ok ? "ok  " : "FAIL"} ${text}`); if (!ok) bad++; };
const b = await launch();
const cmp = "window.orderflow.compare";
const state = () => b.ev(`const c=${cmp},[A,B]=c.data;const leg=[...document.querySelectorAll('#compare .cmp-legend')].map((l)=>l.textContent);
  return JSON.stringify({open:c.isOpen,a:A?.symbol,b:B?.symbol,na:A?.candles.t.length??0,nb:B?.candles.t.length??0,tf:c.tf,
  aBv:!!A?.candles.bv,bBv:!!B?.candles.bv,aFund:A&&'t' in A.funding,bFund:B&&'t' in B.funding,aOi:A&&'t' in A.oi,bOiNa:B&&B.oi.na,
  perfA0:c.derived?Math.abs([...c.derived.perfA.values()][0]??9):9,perfB0:c.derived?Math.abs([...c.derived.perfB.values()][0]??9):9,
  div:c.derived?.div.size??0,gap:c.derived?.gap?c.derived.gap.size:null,ratio:c.derived?.ratio,
  note:document.getElementById('cmp-note').classList.contains('hidden')?null:document.getElementById('cmp-note').textContent,
  leg,errors:c.errors,url:location.search})`).then(JSON.parse);
const status = () => b.ev("return document.getElementById('cmp-status').textContent");
/** Until the pair (and, if given, at least `min` candles a side) is on screen. */
const waitLoaded = async (a, bb, min = 1) => {
  for (let i = 0; i < 240; i++) { const s = await state(); if (s.a === a && s.b === bb && s.na >= min && s.nb >= min) return s; await sleep(500); }
  console.log("  (status:", await status(), ")"); return state();
};

// open from a link: QQQUSDT (Binance) vs xyz:XYZ100 (Hyperliquid), 1 h over a week
await b.go(`${APP}/?symbol=BTCUSDT&tf=1m&cmp=${encodeURIComponent("binance-usdm:QQQUSDT|hyperliquid:xyz:XYZ100|1h|7")}`, "!!window.orderflow?.compare?.isOpen");
let s = await waitLoaded("binance-usdm:QQQUSDT", "hyperliquid:xyz:XYZ100");
check(s.open && s.na > 100 && s.nb > 100, `a link opens compare: ${s.na} and ${s.nb} hourly candles, each from its own exchange`);
check(/Binance/.test(s.leg[0]) && /Hyperliquid · XYZ/.test(s.leg[1]), `badges: "${s.leg[0].slice(0, 40)}" / "${s.leg[1].slice(0, 40)}"`);
check(s.note && /QQQUSDT and xyz:XYZ100 are proxy perpetuals/.test(s.note) && /never merged/.test(s.note), `proxy note: "${s.note?.slice(0, 90)}..."`);
check(s.perfA0 < 1e-9 && s.perfB0 < 1e-9 && s.div > 100, `performance starts at 0% on both at the first common candle; ${s.div} divergence points`);
check(s.gap === null && s.ratio > 20, `different price scales (ratio ${s.ratio?.toFixed(1)}): price gap n/a, the % lines compare`);
check(s.aBv && !s.bBv && /CVD.*QQQUSDT.*xyz:XYZ100 n\/a/.test(s.leg.join(" | ")), "CVD: Binance has it, Hyperliquid n/a (no buy/sell split)");
check(s.aFund && s.bFund, "funding per hour from both");
check(s.aOi && /no open interest history/.test(s.bOiNa ?? ""), `open interest: Binance yes, Hyperliquid n/a ("${s.bOiNa}")`);
await b.shot("compare_qqq_xyz100");

// one time axis: moving the first chart moves the others
const ranges = await b.ev(`const c=${cmp};const r={from:${"Date.now()/1000-3*86400"},to:${"Date.now()/1000-86400"}};c.a.chart.timeScale().setVisibleRange(r);
  await new Promise((x)=>setTimeout(x,300));return JSON.stringify([c.a.chart,c.b.chart,c.rel].map((x)=>x.timeScale().getVisibleRange()))`).then(JSON.parse);
const sameRange = ranges.every((r) => r && Math.abs(r.from - ranges[0].from) <= 3600 && Math.abs(r.to - ranges[0].to) <= 3600);
check(sameRange, `scrolling one chart moves all three: ${ranges.map((r) => r && `${r.from}-${r.to}`).join(", ")}`);

// gold on both exchanges quotes the same thing: the price gap appears
await b.ev(`const c=${cmp};c.selA.value='binance-usdm:XAUUSDT';c.selB.value='hyperliquid:xyz:GOLD';c.selB.dispatchEvent(new Event('change'));return 1`);
s = await waitLoaded("binance-usdm:XAUUSDT", "hyperliquid:xyz:GOLD");
check(s.gap > 100 && s.ratio > 0.95 && s.ratio < 1.05, `XAUUSDT vs xyz:GOLD: price gap shown at ${s.gap} candles (ratio ${s.ratio?.toFixed(4)})`);
await b.shot("compare_gold");

// a long range moves to a longer timeframe (at most 5000 candles); 1 day over a year
await b.ev(`document.querySelector('#compare [data-tf="1m"]').click();return 1`); await sleep(300);
await b.ev(`const r=document.getElementById('cmp-range');r.value='365';r.dispatchEvent(new Event('change'));return 1`);
s = await waitLoaded("binance-usdm:XAUUSDT", "hyperliquid:xyz:GOLD", 1000);
check(s.tf === "4h" && s.na > 1000 && s.na <= 5000 && s.nb <= 5000, `1 year at 1m would be 525,600 candles: moved to ${s.tf} (${s.na} / ${s.nb})`);

// close: back to the chart, the link forgets compare; from BTCUSDT the partner is Hyperliquid's BTC
await b.ev(`document.querySelector('#cmp-close').click();return 1`); await sleep(300);
s = await state();
check(!s.open && !/cmp=/.test(s.url), "Close compare: hidden, and the link no longer opens it");
await b.ev(`document.getElementById('cmp-toggle').click();return 1`);
s = await waitLoaded("binance-usdm:BTCUSDT", "hyperliquid:BTC");
check(s.a === "binance-usdm:BTCUSDT" && s.b === "hyperliquid:BTC", `Compare from BTCUSDT suggests ${s.b}`);
check(s.gap !== null && s.note === null, "BTC on both: price gap shown, no proxy note");
console.log("page errors:", b.errors.slice(0, 3));
check(!b.errors.length, "no page errors");
console.log(bad ? `${bad} FAILURES` : "ALL OK");
b.close(); setTimeout(() => process.exit(bad ? 1 : 0), 1500);
