// The built desktop app (Windows): node tests/desktop_check.mjs <path to StrixCharts.exe>
// Starts it with a debugging port, then checks: the chart loads; the page has no Node.js or Electron; the server
// sends its Content-Security-Policy; the page cannot reach the internet; other programs get 403 without the
// launch token; data goes to %LOCALAPPDATA%\StrixCharts\data; closing the app, or killing it, stops the server.
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const EXE = process.argv[2];
const CDP = 9340;
let bad = 0;
const check = (ok, text) => { console.log(`${ok ? "ok  " : "FAIL"} ${text}`); if (!ok) bad++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = () => execSync('tasklist /FI "IMAGENAME eq strixcharts-server.exe" /NH').toString().split("\n").filter((l) => l.includes("strixcharts-server")).length;

const app = spawn(EXE, [`--remote-debugging-port=${CDP}`], { stdio: "ignore" });
let target;
for (let i = 0; i < 240 && !target; i++) {
  await sleep(500);
  try { target = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find((t) => t.type === "page" && t.url.startsWith("http://127.0.0.1:")); } catch { /* not up yet */ }
}
check(!!target, `the window shows ${target?.url}`);
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const wait = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { wait.get(d.id)?.(d); wait.delete(d.id); } };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => (await send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.result.value;

for (let i = 0; i < 120; i++) { if (await ev("return !!window.orderflow && !!document.querySelector('#sym-btn')?.textContent")) break; await sleep(500); }
const page = JSON.parse(await ev(`return JSON.stringify({btn:document.getElementById('sym-btn').textContent,
  require:typeof require, process:typeof process, electron:typeof window.electron, nodeBuffer:typeof Buffer})`));
check(/Binance|Hyperliquid/.test(page.btn), `the app runs: symbol button "${page.btn}"`);
check(page.require === "undefined" && page.process === "undefined" && page.nodeBuffer === "undefined", `no Node.js in the page (require ${page.require}, process ${page.process})`);
const csp = await ev("const r=await fetch('/');return r.headers.get('content-security-policy')");
check(/script-src 'self'/.test(csp ?? "") && /object-src 'none'/.test(csp ?? ""), `CSP: ${csp?.slice(0, 70)}...`);
const outside = await ev("try{await fetch('https://example.com/');return 'reached'}catch(e){return 'blocked'}");
check(outside === "blocked", `the page cannot reach the internet (${outside})`);
const port = new URL(target.url).port;
const noToken = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.status);
check(noToken === 403, `another program without the token: HTTP ${noToken}`);
const dataDir = path.join(process.env.LOCALAPPDATA, "StrixCharts", "data");
check(fs.existsSync(path.join(dataDir, "app.sqlite3")), `data in ${dataDir}`);
check(servers() === 1, "one server process while the app runs");

ws.send(JSON.stringify({ id: ++id, method: "Runtime.evaluate", params: { expression: "window.close()" } })); // as a user closes it
for (let i = 0; i < 20 && servers() > 0; i++) await sleep(500);
check(servers() === 0, "closing the app stops the server");
app.kill();

// a crash (the app killed outright, as Task Manager would): the server must not stay behind
const again = spawn(EXE, [], { stdio: "ignore" });
for (let i = 0; i < 120 && servers() === 0; i++) await sleep(500);
await sleep(3000);
check(servers() === 1, "started again");
again.kill();  // (TerminateProcess: no clean quit, the server is not told)
for (let i = 0; i < 20 && servers() > 0; i++) await sleep(500);
check(servers() === 0, "the app killed outright: the server stops by itself");
console.log(bad ? `${bad} FAILURES` : "ALL OK");
process.exit(bad ? 1 : 0);
