// The service worker: the app opens from files saved on the device, and a new version arrives as one set.
// Run: node tests/browser-sw.mjs <outdir>
import { createRequire } from "node:module"; import http from "node:http"; import fs from "node:fs"; import path from "node:path";
const { chromium } = createRequire("/opt/npm-tools/node_modules/")("playwright");
const OUT = process.argv[2]; fs.mkdirSync(OUT, { recursive: true });
const ROOT = new URL("../public/", import.meta.url).pathname;

let down = false, newVersion = false, changedOnly = false;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const srv = http.createServer((rq, res) => {
  if (down) return rq.socket.destroy();
  const u = new URL(rq.url, "http://x");
  if (u.pathname.startsWith("/api/")) { res.writeHead(404); return res.end(); }
  const f = path.join(ROOT, u.pathname === "/" ? "index.html" : u.pathname);
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  let body = fs.readFileSync(f, "utf8");
  if ((newVersion || changedOnly) && u.pathname === "/js/app.js") body += "\nwindow.__version = 'new';\n";
  if (newVersion && u.pathname === "/sw.js") body = body.replace(/const CACHE = "([^"]+)";/, 'const CACHE = "$1-next";');
  res.writeHead(200, { "content-type": types[path.extname(f)] || "text/plain", "cache-control": "no-cache" }); res.end(body);
}).listen(5192);

const errors = [];
const check = (c, m) => (c ? console.log("ok -", m) : errors.push("CHECK FAILED: " + m));
const b = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript(() => localStorage.setItem("crate.testSW", "1"));
await ctx.route(/fonts\.|jsdelivr/, (r) => r.abort());
const p = await ctx.newPage();
const pageErrors = []; p.on("pageerror", (e) => pageErrors.push(e.message));
p.on("console", (m) => { if (process.env.DEBUG) console.log("console:", m.text()); });

// first visit: the worker installs and saves the app
await p.goto("http://localhost:5192/?demo"); await p.waitForSelector(".row");
await p.evaluate(() => navigator.serviceWorker.ready);
await p.reload(); await p.waitForSelector(".row");
check(await p.evaluate(() => !!navigator.serviceWorker.controller), "the service worker looks after the page");

// no connection: still opens
down = true;
await p.reload(); await p.waitForSelector(".row", { timeout: 5000 }).catch(() => {});
check(await p.locator(".row").count() > 0, "the app opens with no connection at all");
down = false;

// a changed file without a new version isn't picked up, so the app's files always match each other
changedOnly = true;
await p.reload(); await p.waitForSelector(".row");
check(await p.evaluate(() => window.__version) === undefined, "a file changed on its own isn't mixed in");
changedOnly = false;

// a new version (new CACHE name): installed, and the page switches to it straight after opening
newVersion = true;
await p.reload(); await p.waitForSelector(".row");
await p.waitForFunction(() => window.__version === "new", null, { timeout: 8000 }).catch(() => {});
check(await p.evaluate(() => window.__version) === "new", "a new version is picked up on the first open after it's published");
await p.waitForTimeout(5000);   // let the switch-over reload finish
await p.reload().catch(() => p.reload()); await p.waitForSelector(".row");
check(await p.evaluate(() => window.__version) === "new", "and stays");
check(await p.evaluate(async () => (await caches.keys()).length) === 1, "the old version's files are cleared away");
check(!pageErrors.length, "no page errors" + (pageErrors.length ? ": " + pageErrors.join("; ") : ""));

console.log(errors.length ? "\nERRORS:\n" + errors.join("\n") : "\nno errors");
await b.close(); srv.close();
