// The symbol picker, the exchange badge and the proxy note, in the browser (Windows + Edge like book_check.mjs).
// Start the app, then:  node tests/ui_check.mjs [app url]
// Real Binance and Hyperliquid answer (live mode is used for markets without an archive).
import { launch, sleep } from "./standin/cdp.mjs";
const APP = process.argv[2] ?? "http://localhost:8765";
let bad = 0;
const check = (ok, text) => { console.log(`${ok ? "ok  " : "FAIL"} ${text}`); if (!ok) bad++; };
const b = await launch();
const q = (expr) => b.ev(`return ${expr}`);
const type = async (text) => {
  await b.ev(`const i=document.querySelector('.sym-search');i.value=${JSON.stringify(text)};i.dispatchEvent(new Event('input'));return 1`);
  await sleep(150);
};
const rows = () => b.ev("return JSON.stringify([...document.querySelectorAll('.sym-row')].map((r)=>r.dataset.key))").then(JSON.parse);
const view = () => b.ev(`return JSON.stringify({sel:document.getElementById('symbol').value,
  btn:document.getElementById('sym-btn').textContent,
  note:document.getElementById('proxy-note').classList.contains('hidden')?null:document.getElementById('proxy-note').textContent,
  legend:document.getElementById('legend').textContent, live:!!window.orderflow.replay?.status})`).then(JSON.parse);
const waitFor = async (expr, ms = 60000) => { for (let t = 0; t < ms; t += 500) { if (await b.ev(`return ${expr}`)) return true; await sleep(500); } return false; };

await b.go(`${APP}/?symbol=BTCUSDT&tf=1m`);
let v = await view();
check(v.sel === "binance-usdm:BTCUSDT" && /BTCUSDT/.test(v.btn) && /Binance/.test(v.btn), `an old link (symbol=BTCUSDT) opens binance-usdm:BTCUSDT; button "${v.btn}"`);
check(v.note === null, "no proxy note on a crypto market");

// open with the button: every instrument, by volume
await b.ev("document.getElementById('sym-btn').click();return 1"); await sleep(300);
check(await q("!document.getElementById('sym-pop').classList.contains('hidden')"), "the button opens the picker");
let r = await rows();
check(r.length === 150 && (await q("document.querySelector('.sym-more')?.textContent ?? ''")).includes("more"), `${r.length} rows shown, the rest by typing`);
await type("gold");
r = await rows();
check(r[0] === "hyperliquid:xyz:GOLD", `"gold": ${r.slice(0, 3).join(", ")}`);
await type("qqq");
r = await rows();
check(r[0] === "binance-usdm:QQQUSDT", `"qqq": ${r.slice(0, 3).join(", ")}`);
await b.ev("document.querySelector('[data-kind=hip3]').click();document.querySelector('.sym-search').value='';document.querySelector('.sym-search').dispatchEvent(new Event('input'));return 1"); await sleep(200);
r = await rows();
check(r.length > 0 && r.every((k) => k.startsWith("hyperliquid:") && k.includes(":", 12)), `HIP-3 filter: ${r.length} rows, all HIP-3 (${r.slice(0, 3).join(", ")})`);
await b.ev("document.querySelector('[data-kind=all]').click();return 1");
await b.shot("picker_open");

// keyboard: type, Enter picks; in history a market without an archive starts live with Load
await type("xyz:xyz100");
await b.ev("document.querySelector('.sym-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));return 1"); await sleep(300);
v = await view();
check(v.sel === "hyperliquid:xyz:XYZ100" && (await q("document.getElementById('sym-pop').classList.contains('hidden')")), `Enter picks ${v.sel} and closes the picker`);
check(v.note === null && /proxy/.test(v.btn), `history: the chart still shows BTCUSDT (no note) until Load; button "${v.btn}"`);
// History of a past day without an archive = what was recorded: the status says how much, or that nothing was
await b.ev("document.getElementById('load').click();return 1");
await waitFor("/recorded|Nothing was recorded/.test(document.getElementById('status').textContent)", 60000);
const hist = await q("document.getElementById('status').textContent");
check(/recorded .* h of \d+ h|Nothing was recorded/.test(hist), `History of a past day of a market without an archive: "${hist.slice(0, 110)}"`);
await b.ev("document.querySelector('[data-mode=live]').click();return 1");
check(await waitFor("!!window.orderflow.replay?.status && document.getElementById('overlay').classList.contains('hidden')"), "Live opens it");
await sleep(1500);
v = await view();
check(/Hyperliquid · XYZ/.test(v.legend), `chart legend badge: "${v.legend.slice(0, 60)}"`);
check(v.note && /proxy/.test(v.note) && /not CME, Nasdaq or exchange data/.test(v.note), `proxy note: "${v.note}"`);
await b.shot("proxy_hip3");

// while live, picking switches at once: an equity TradFi proxy names the ETFs
await b.ev("document.getElementById('sym-btn').click();return 1"); await sleep(200);
await type("qqqusdt");
await b.ev("document.querySelector('.sym-row').click();return 1");
check(await waitFor("window.orderflow.replay?.plan?.symbol==='binance-usdm:QQQUSDT' && document.getElementById('overlay').classList.contains('hidden')"), "picking while live switches to QQQUSDT");
await sleep(1500);
v = await view();
check(v.note && /ETFs \(QQQ, SPY\), not the Nasdaq-100 or S&P 500/.test(v.note) && /Binance/.test(v.legend), `QQQUSDT note: "${v.note}"`);
await b.shot("proxy_qqq");

// "/" opens it; a crypto market drops the note
await b.ev("document.body.focus();window.dispatchEvent(new KeyboardEvent('keydown',{key:'/',bubbles:true}));return 1"); await sleep(200);
check(await q("!document.getElementById('sym-pop').classList.contains('hidden')"), '"/" opens the picker');
r = await rows();
check(r[0] === "binance-usdm:QQQUSDT" && r[1] === "hyperliquid:xyz:XYZ100", `recent picks on top: ${r.slice(0, 2).join(", ")}`);
await type("btcusdt");
await b.ev("document.querySelector('.sym-row').click();return 1");
await waitFor("window.orderflow.replay?.plan?.symbol==='binance-usdm:BTCUSDT'");
v = await view();
check(v.note === null, "back on BTCUSDT: no proxy note");
console.log("page errors:", b.errors.slice(0, 3));
check(!b.errors.length, "no page errors");
console.log(bad ? `${bad} FAILURES` : "ALL OK");
b.close(); setTimeout(() => process.exit(bad ? 1 : 0), 1500);
