// Hyperliquid live in the browser (real Hyperliquid, Windows + Edge like book_check.mjs). Start the app, then:
//   node tests/hl_live_check.mjs [app url] [instrument key]
// Checks: the page loads a HIP-3 market live with the ladder; time before the connection is 1-minute candles without a
// buy/sell split (marked, never shown as numbers); trades recorded since the first whole minute after connecting
// have the split; the fill controls give way to a note and a Record button, which switches recording on and off.
import { launch, sleep } from "./standin/cdp.mjs";
const APP = process.argv[2] ?? "http://localhost:8765", KEY = process.argv[3] ?? "hyperliquid:xyz:GOLD";
let bad = 0;
const check = (ok, text) => { console.log(`${ok ? "ok  " : "FAIL"} ${text}`); if (!ok) bad++; };
const st = (b) => b.ev(`const r=window.orderflow.replay,l=window.orderflow.ladder,c=window.orderflow.candles;
  const ns=c.nosplit??[],n=c.t.length;
  return JSON.stringify({live:!!(r&&r.status),n,nosplit:ns.filter((x)=>x===1).length,lastSplit:n?ns[n-1]===0:null,
    lastN:n?c.n[n-1]:null,firstNosplitV:n&&ns[0]===1?c.v[0]:null,rows:l?.shown?.length??0,
    source:document.getElementById('source').textContent,
    fill:!document.getElementById('lv-fill-group').classList.contains('hidden'),
    nofill:document.getElementById('lv-nofill-text').textContent,
    record:document.getElementById('lv-record').classList.contains('hidden')?null:document.getElementById('lv-record').textContent})`).then(JSON.parse);

const b = await launch();
await b.go(`${APP}/?symbol=${encodeURIComponent(KEY)}&tf=1m&panes=vol,delta,cvd&fp=1&live=1&ld=0&dom=1`);
await sleep(8000);
let s = await st(b);
check(s.live && s.n > 0, `${KEY} live: ${s.n} candles`);
check(/Hyperliquid/.test(s.source) && /no trade archive/.test(s.source), `source line: "${s.source}"`);
check(s.nosplit > 0 && s.firstNosplitV !== null && s.firstNosplitV >= 0, `time before connecting: ${s.nosplit} candles without buy/sell split (volume ${s.firstNosplitV} kept)`);
check(s.rows > 0, `ladder shows ${s.rows} rows`);
check(!s.fill && s.record !== null, `no fill controls; note "${s.nofill}"; button "${s.record}"`);

// recording on and off
await b.ev("document.getElementById('lv-record').click();return 1"); await sleep(1500);
const on = await (await fetch(`${APP}/api/recording`)).json();
await b.ev("document.getElementById('lv-record').click();return 1"); await sleep(1500);
const off = await (await fetch(`${APP}/api/recording`)).json();
check(KEY in on && !(KEY in off), `Record switches recording on (${Object.keys(on)}) and off (${Object.keys(off)})`);

// after the first whole minute since connecting: the newest candle is built from trades (split known)
for (let i = 0; i < 48; i++) { await sleep(2500); s = await st(b); if (s.lastSplit) break; }
check(s.lastSplit === true, `newest candle from recorded trades: split known, ${s.lastN} trades`);
await b.shot("hl_live");
console.log("page errors:", b.errors.slice(0, 3));
check(!b.errors.length, "no page errors");
console.log(bad ? `${bad} FAILURES` : "ALL OK");
b.close(); setTimeout(() => process.exit(bad ? 1 : 0), 1500);
