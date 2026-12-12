// StrixCharts desktop: starts the local server (the frozen Python app in resources/server) and shows it in a window.
//
// Security:
// - the window runs with contextIsolation, sandbox and no Node.js (no preload: the page needs nothing from Electron)
// - the server listens on 127.0.0.1 only and answers only requests carrying this launch's random token, set as an
//   HttpOnly cookie in this window's session (see server/guard.py); other programs and web pages get 403
// - the page may load nothing but the local server (requests elsewhere are cancelled; the server also sends a strict
//   Content-Security-Policy); https links open in the system browser; no permissions (camera, notifications, ...)
// - Electron fuses (package.json): no ELECTRON_RUN_AS_NODE, no NODE_OPTIONS, no --inspect, app code only from the asar
"use strict";
const { app, BrowserWindow, Menu, dialog, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

// A stable port keeps the page's origin, and so its saved settings (text size, recent symbols), from run to run.
const PORTS = Array.from({ length: 10 }, (_, i) => 38765 + i);
const READY = /STRIXCHARTS READY (\d+)/;
let server = null;
let win = null;
let origin = "";

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(start).catch((err) => fail(String(err && err.stack || err)));
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer().once("error", () => resolve(false)).once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
  });
}

/** Where the frozen server is (installed), or how to run it from the source tree (development: STRIX_PYTHON). */
function serverCommand() {
  if (app.isPackaged) {
    const exe = process.platform === "win32" ? "strixcharts-server.exe" : "strixcharts-server";
    const dir = path.join(process.resourcesPath, "server");
    return { cmd: path.join(dir, exe), args: [], cwd: dir };
  }
  return { cmd: process.env.STRIX_PYTHON || "python", args: ["-m", "server"], cwd: path.resolve(__dirname, "..") };
}

/** Downloaded and recorded data: per user, outside the (read-only) program folder. Roaming profiles stay small. */
function dataDir() {
  const base = process.platform === "win32" && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "StrixCharts")
    : app.getPath("userData");
  return path.join(base, "data");
}

function startServer(port, token) {
  const { cmd, args, cwd } = serverCommand();
  const logFile = path.join(app.getPath("userData"), "server.log");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  try { if (fs.statSync(logFile).size > 2_000_000) fs.renameSync(logFile, logFile + ".1"); } catch { /* no log yet */ }
  const log = fs.createWriteStream(logFile, { flags: "a" });
  log.write(`\n--- ${new Date().toISOString()} starting ${cmd} on port ${port}\n`);
  server = spawn(cmd, args, {
    cwd,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],   // (stdin stays open: the server stops when it closes, even if this app crashes)
    env: {
      ...process.env,
      ORDERFLOW_DESKTOP: "1",
      ORDERFLOW_PORT: String(port),
      ORDERFLOW_TOKEN: token,
      ORDERFLOW_DATA_DIR: dataDir(),
      PYTHONUNBUFFERED: "1",
    },
  });
  server.stderr.pipe(log);
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`The StrixCharts server did not start within 90 s (log: ${logFile})`)), 90_000);
    server.stdout.on("data", (b) => {
      log.write(b);
      out += b.toString();
      const m = READY.exec(out);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    server.once("error", (e) => { clearTimeout(timer); reject(e); });
    server.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`The StrixCharts server stopped (exit code ${code}). Details: ${logFile}`));
      if (win && !app.isQuitting) fail(`The StrixCharts server stopped (exit code ${code}). Details are in ${logFile}`);
    });
  });
}

async function start() {
  Menu.setApplicationMenu(null);
  let port = 0;
  for (const p of PORTS) if (await portFree(p)) { port = p; break; }
  if (!port) throw new Error(`Ports ${PORTS[0]}-${PORTS[PORTS.length - 1]} are all in use`);
  const token = crypto.randomBytes(32).toString("hex");
  await startServer(port, token);
  origin = `http://127.0.0.1:${port}`;

  const ses = session.defaultSession;
  await ses.cookies.set({ url: origin, name: "strix_token", value: token, httpOnly: true, sameSite: "strict" });
  ses.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  const allowed = [`${origin}/`, `ws://127.0.0.1:${port}/`, "devtools://", "chrome-extension://"];
  ses.webRequest.onBeforeRequest((details, done) => done({ cancel: !allowed.some((a) => details.url.startsWith(a)) }));

  win = new BrowserWindow({
    width: 1600, height: 950, minWidth: 900, minHeight: 600,
    backgroundColor: "#0b0e13", title: "StrixCharts", show: false,
    webPreferences: secureWebPreferences(),
  });
  win.once("ready-to-show", () => win.show());
  win.loadURL(`${origin}/`);
}

function secureWebPreferences() {
  return {
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    spellcheck: false,
    devTools: !app.isPackaged,
  };
}

// every window (also Help, opened from the page): local pages stay in the app, https links go to the browser
app.on("web-contents-created", (_e, contents) => {
  contents.on("will-attach-webview", (e) => e.preventDefault());
  contents.on("will-navigate", (e, url) => {
    if (url.startsWith(`${origin}/`)) return;
    e.preventDefault();
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`${origin}/`)) {
      return { action: "allow", overrideBrowserWindowOptions: { width: 1000, height: 800, backgroundColor: "#0b0e13", webPreferences: secureWebPreferences() } };
    }
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
});

function fail(message) {
  dialog.showErrorBox("StrixCharts", message);
  app.quit();
}

app.on("before-quit", () => {
  app.isQuitting = true;
  if (server && server.exitCode === null) server.kill();
});
app.on("window-all-closed", () => app.quit());
