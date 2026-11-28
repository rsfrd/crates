// The live-site path (Supabase sign-in, passphrase, owner check, import) against a stand-in Supabase.
// Run: node tests/browser-live.mjs <outdir>
import { createRequire } from "node:module"; import http from "node:http"; import fs from "node:fs"; import path from "node:path";
const { chromium } = createRequire("/opt/npm-tools/node_modules/")("playwright");
const OUT = process.argv[2]; fs.mkdirSync(OUT, { recursive: true });
const ROOT = new URL("../public/", import.meta.url).pathname;

// A tiny supabase-js look-alike that runs in the page. `window.__sb` sets up how the "server" behaves.
const FAKE_SUPABASE = `
const cfg = window.__sb;
const KEY = "fake-sb-session";
// The "server" keeps its data in localStorage, so a reload is like coming back to a real site.
const DB = "fake-db";
const rows = JSON.parse(localStorage.getItem(DB) || "null") || cfg.rows;
const save = () => localStorage.setItem(DB, JSON.stringify(rows));
if (!localStorage.getItem(DB)) save();
const log = (entry) => { const l = JSON.parse(localStorage.getItem("fake-log") || "[]"); l.push(entry); localStorage.setItem("fake-log", JSON.stringify(l)); };
const wait = () => new Promise((r) => setTimeout(r, cfg.delay || 0));
const now = () => new Date().toISOString();
// Like supabase-js: if storage is full the session can't be saved, so it lasts only until a reload.
let memorySession = null;
const who = () => { try { return JSON.parse(localStorage.getItem(KEY)) || memorySession; } catch { return memorySession; } };
const err = (message, code) => ({ data: null, error: { message, code } });
const denied = () => err('new row violates row-level security policy for table "albums"', "42501");
const isOwner = () => who()?.email === cfg.ownerEmail;
function query(table) {
  const q = { table, op: "select", cols: "*", filters: [], since: null, one: false, range: null, payload: null, wantRows: false };
  const run = async () => {
    if (table === "albums") await wait();
    if (table === "site_settings") return cfg.settings ? { data: cfg.settings, error: null } : err('relation "site_settings" does not exist', "42P01");
    if (!who()) return { data: [], error: null };
    let set = rows.filter((r) => q.filters.every(([k, v]) => r[k] === v) && (!q.since || r.updated_at >= q.since));
    if (q.op === "select") {
      if (table === "albums" && !q.sample && (!q.range || q.range[0] === 0)) log(q.cols === "id" ? "ids" : q.since ? "changes" : "everything");
      if (q.range) set = set.slice(q.range[0], q.range[1] + 1);
      return { data: q.cols === "id" ? set.map((r) => ({ id: r.id })) : set, error: null };
    }
    if (cfg.rules && !isOwner()) return denied();
    if (q.op === "insert") {
      const list = (Array.isArray(q.payload) ? q.payload : [q.payload]).map((r) => ({ id: crypto.randomUUID(), genres: [], crates: [], tracks: [], credits: [], personnel_hint: [], for_sale: false, created_at: now(), ...r, updated_at: now() }));
      rows.push(...list); save(); cfg.inserted = (cfg.inserted || 0) + list.length;
      return { data: q.one ? list[0] : list, error: null };
    }
    if (q.op === "update") { set.forEach((r) => Object.assign(r, q.payload, { updated_at: now() })); save(); return q.one ? (set[0] ? { data: set[0], error: null } : err("no rows")) : { data: set, error: null }; }
    if (q.op === "delete") { for (const r of set) rows.splice(rows.indexOf(r), 1); save(); return { data: null, error: null }; }
  };
  const b = {
    select(cols) { if (q.op === "select" && cols) q.cols = cols; return b; }, order() { return b; }, gte(k, v) { q.since = v; return b; }, range(a, z) { q.range = [a, z]; return b; }, limit(n) { q.range = [0, n - 1]; q.sample = true; return b; },
    insert(p) { q.op = "insert"; q.payload = p; return b; }, update(p) { q.op = "update"; q.payload = p; return b; }, delete() { q.op = "delete"; return b; },
    eq(k, v) { q.filters.push([k, v]); return b; }, single() { q.one = true; return b; },
    then(ok, no) { return run().then(ok, no); },
  };
  return b;
}
export function createClient() {
  return {
    auth: {
      async getSession() { const u = who(); return { data: { session: u ? { access_token: "tok-" + u.email, user: u } : null } }; },
      async signInWithPassword({ email, password }) {
        const u = cfg.users.find((x) => x.email === email && x.password === password);
        if (!u) return err("Invalid login credentials");
        try { localStorage.setItem(KEY, JSON.stringify({ email })); } catch { memorySession = { email }; }
        return { data: { user: { email } }, error: null };
      },
      async signOut() { localStorage.removeItem(KEY); memorySession = null; return { error: null }; },
    },
    from: query,
    async rpc(name) {
      if (name !== "is_owner") return err("unknown");
      await wait();
      if (!cfg.rules) return err("Could not find the function public.is_owner without parameters in the schema cache", "PGRST202");
      return { data: isOwner(), error: null };
    },
    storage: { from() { return { async upload(name) { if (cfg.rules && !isOwner()) return err("new row violates row-level security policy"); log("upload " + name.split("/").pop().split("-")[0].length); return { data: {}, error: null }; }, getPublicUrl(n) { return { data: { publicUrl: "/covers/" + n } }; } }; } },
  };
}`;

const imageFetches = [];
let configDelay = 0, configDown = false;   // a slow-to-wake or unreachable server
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
const srv = http.createServer((rq, res) => {
  const u = new URL(rq.url, "http://x");
  if (u.pathname === "/api/config" && configDown) { rq.socket.destroy(); return; }
  if (u.pathname === "/api/config" && configDelay) { setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"supabaseUrl":"https://fake.supabase.co","supabaseAnonKey":"anon"}'); }, configDelay); return; }
  if (u.pathname === "/api/config") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"supabaseUrl":"https://fake.supabase.co","supabaseAnonKey":"anon"}'); }
  if (u.pathname === "/api/image") {
    imageFetches.push(u.searchParams.get("url"));
    // a 4x4 grey PNG
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGNoaGhgwA0YRqZ0AHKGCYEjJCxNAAAAAElFTkSuQmCC", "base64"));
  }
  if (u.pathname.startsWith("/api/")) { res.writeHead(404); return res.end(); }
  const f = path.join(ROOT, u.pathname === "/" ? "index.html" : u.pathname);
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": types[path.extname(f)] || "text/plain" }); res.end(fs.readFileSync(f));
}).listen(5188);

const errors = [];
const check = (c, m) => (c ? console.log("ok -", m) : errors.push("CHECK FAILED: " + m));
const b = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });

async function site(setup) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await ctx.addInitScript((s) => { window.__sb = s; }, setup);
  await ctx.route(/fonts\./, (r) => r.abort());
  await ctx.route(/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/, (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: FAKE_SUPABASE }));
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  return p;
}
const rec = (i, extra = {}) => ({ id: "r" + i, updated_at: "2026-01-0" + Math.min(i, 9) + "T00:00:00.000Z", artist: "Artist " + i, title: "Album " + i, status: "owned", genres: ["Jazz"], crates: [], tracks: [], credits: [], personnel_hint: [], for_sale: false, notes: "condition notes " + i, created_at: "2026-01-01", enrich_status: "matched", price: null, sort_as: null, master_id: null, ...extra });
const toastSays = (p, t) => p.waitForFunction((t) => document.querySelector("#toast")?.textContent.includes(t), t, { timeout: 3000 }).then(() => true, () => false);

// ---- a site with owner + guest set up
const p = await site({
  rules: true, ownerEmail: "me@example.com",
  users: [{ email: "me@example.com", password: "owner-pw" }, { email: "guests@example.com", password: "blue velvet lp" }],
  settings: [{ key: "site_name", value: "Sam’s Shelves" }, { key: "guest_email", value: "guests@example.com" }],
  rows: [rec(1), rec(2), rec(3, { status: "want" })],
});
await p.goto("http://localhost:5188/"); await p.waitForSelector(".login");
check((await p.textContent(".login h1")) === "Sam’s Shelves" && (await p.title()) === "Sam’s Shelves", "site name comes from settings, before signing in");
check(await p.locator('input[name="passphrase"]').count() === 1 && await p.locator("#to-owner").count() === 1, "passphrase first, owner sign-in link below");
await p.screenshot({ path: path.join(OUT, "l01-passphrase.png") });
await p.fill('input[name="passphrase"]', "wrong words"); await p.click("#login-guest button");
await p.waitForSelector(".login .note.warn");
check((await p.textContent(".login")).includes("That passphrase didn’t work"), "a wrong passphrase says so");
await p.fill('input[name="passphrase"]', "blue velvet lp"); await p.click("#login-guest button");
await p.waitForSelector(".row");
check((await p.textContent("#count")).includes("view only") && (await p.textContent(".brand h1")) === "Sam’s Shelves", "the passphrase opens a view-only copy");
await p.click('a.fab[href="#/add"]', { force: true });
check(await toastSays(p, "view-only"), "Add is view only");
await p.goto("http://localhost:5188/#/album/r1"); await p.waitForSelector(".album-title");
check((await p.inputValue("#notes")).includes("condition notes 1"), "guests see notes");
await p.goto("http://localhost:5188/#/import/csv"); await p.waitForTimeout(400);
check(!(await p.locator("#imp-file").count()), "guests can’t open the import screen by address");
// the guest stays signed in after a reload
await p.reload(); await p.waitForSelector(".row");
check((await p.textContent("#count")).includes("view only"), "guest stays signed in after a reload");
// sign out, then the owner signs in
await p.goto("http://localhost:5188/#/tools"); await p.waitForSelector("#signout");
await p.click("#signout"); await p.waitForSelector(".login");
await p.click("#to-owner"); await p.fill('input[name="email"]', "me@example.com"); await p.fill('input[name="password"]', "owner-pw");
await p.screenshot({ path: path.join(OUT, "l02-owner.png") });
await p.click("#login button"); await p.waitForSelector(".row");
check(!(await p.textContent("#count")).includes("view only") && await p.getAttribute('a.fab[href="#/add"]', "aria-disabled") === null, "the owner gets everything");
// the owner imports a spreadsheet into the live database
await p.goto("http://localhost:5188/#/import/csv"); await p.waitForSelector('label[for="imp-file"]');
const csv = "Artist,Album\n" + Array.from({ length: 450 }, (_, i) => `Band ${i},Record ${i}`).join("\n");
await p.setInputFiles("#imp-file", { name: "big.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
await p.waitForSelector("#imp-save"); await p.click("#imp-save");
await p.waitForSelector(".importer .note strong", { timeout: 10000 });
check((await p.textContent(".importer")).includes("450 records imported") && (await p.evaluate(() => window.__sb.inserted)) === 450, "450 rows saved to Supabase (in batches)");
await p.evaluate(() => { location.hash = "#/"; }); await p.waitForSelector(".row"); await p.waitForTimeout(300);
const cnt = await p.textContent("#count"); check(cnt.includes("452 records"), "they are in the collection: " + cnt);

// ---- coming back: only changes are downloaded
{
  const v = await site({
    rules: true, ownerEmail: "me@example.com", delay: 1200,
    users: [{ email: "me@example.com", password: "owner-pw" }],
    settings: [{ key: "site_name", value: "Sam’s Shelves" }],
    rows: [rec(1), rec(2), rec(3), rec(4, { status: "want" })],
  });
  const logOf = () => v.evaluate(() => JSON.parse(localStorage.getItem("fake-log") || "[]"));
  const clearLog = () => v.evaluate(() => localStorage.removeItem("fake-log"));
  await v.goto("http://localhost:5188/"); await v.waitForSelector(".login");
  await v.fill('input[name="email"]', "me@example.com"); await v.fill('input[name="password"]', "owner-pw"); await v.click("#login button");
  await v.waitForSelector(".row"); await v.waitForTimeout(400);
  check((await logOf()).includes("everything"), "first visit downloads the whole collection");

  await clearLog();
  await v.reload(); await v.waitForSelector(".row");
  check((await v.textContent(".brand h1")) === "Sam’s Shelves", "coming back shows the collection");
  await v.waitForFunction(() => JSON.parse(localStorage.getItem("fake-log") || "[]").length >= 2, null, { timeout: 8000 });
  await v.waitForTimeout(300);
  const l2 = await logOf();
  check(!l2.includes("everything") && l2.includes("changes") && l2.includes("ids"), "and then only asks for what changed: " + l2.join(", "));

  // meanwhile, on another device: one record renamed, one deleted, one added
  await v.evaluate(() => {
    const db = JSON.parse(localStorage.getItem("fake-db"));
    const later = new Date(Date.now() + 1000).toISOString();
    Object.assign(db.find((r) => r.id === "r1"), { title: "Renamed Elsewhere", updated_at: later });
    db.splice(db.findIndex((r) => r.id === "r2"), 1);
    db.push({ ...db[0], id: "r9", title: "Added Elsewhere", created_at: later, updated_at: later });
    localStorage.setItem("fake-db", JSON.stringify(db));
    localStorage.removeItem("fake-log");
  });
  await v.reload(); await v.waitForSelector(".row");
  await v.waitForFunction(() => document.querySelector("#results")?.textContent.includes("Renamed Elsewhere"), null, { timeout: 8000 });
  const list = await v.textContent("#results");
  check(list.includes("Added Elsewhere") && !list.includes("Album 2"), "edits, additions and deletions made elsewhere come through");
  check(!(await logOf()).includes("everything"), "without downloading everything again");
  check((await v.textContent("#count")).includes("3 records"), "count is right: " + (await v.textContent("#count")));

  // opening straight onto an album: the background sync doesn't redraw it when nothing on it changed
  await v.evaluate(() => localStorage.removeItem("fake-log"));
  await v.goto("http://localhost:5188/#/album/r3"); await v.reload(); await v.waitForSelector(".album-title");
  await v.evaluate(() => { document.querySelector("#overlay .panel").dataset.marker = "kept"; });
  await v.waitForFunction(() => JSON.parse(localStorage.getItem("fake-log") || "[]").includes("changes"), null, { timeout: 8000 });
  await v.waitForTimeout(500);
  check(await v.evaluate(() => document.querySelector("#overlay .panel")?.dataset.marker === "kept"), "an open album page isn’t redrawn when the sync brings no changes for it");
  await v.goto("http://localhost:5188/");

  // a database update adds a field: the next visit downloads everything, so every record has it
  await v.evaluate(() => {
    const db = JSON.parse(localStorage.getItem("fake-db"));
    for (const r of db) r.original_year = null;
    localStorage.setItem("fake-db", JSON.stringify(db));
    localStorage.removeItem("fake-log");
  });
  await v.goto("http://localhost:5188/"); await v.reload(); await v.waitForSelector(".row");
  const refetched = await v.waitForFunction(() => JSON.parse(localStorage.getItem("fake-log") || "[]").includes("everything"), null, { timeout: 10000 }).then(() => true, () => false);
  check(refetched, "after a database update adds a field, the next visit downloads everything: " + (await logOf()).join(", "));
  await v.waitForTimeout(1500);

  // a day later, the whole collection is downloaded once as a safety net
  await v.evaluate(() => { localStorage.setItem("crate.fullLoad.v1", String(Date.now() - 25 * 3600 * 1000)); localStorage.removeItem("fake-log"); });
  await v.reload(); await v.waitForSelector(".row");
  await v.waitForFunction(() => JSON.parse(localStorage.getItem("fake-log") || "[]").length >= 1, null, { timeout: 8000 });
  check((await logOf()).includes("everything"), "once a day it downloads everything, to stay in step");

  // signing out: the next visit shows the sign-in screen, not the saved copy
  await v.goto("http://localhost:5188/#/tools"); await v.waitForSelector("#signout");
  await v.click("#signout"); await v.waitForSelector(".login");
  await v.reload(); await v.waitForTimeout(300);
  check(!(await v.locator(".row").count()), "after signing out, coming back doesn’t flash the saved copy");
  await v.waitForSelector(".login");
}

// ---- storage full from an older version's saved copy: signing in must still stick
{
  const f = await site({
    rules: true, ownerEmail: "me@example.com",
    users: [{ email: "me@example.com", password: "owner-pw" }],
    settings: [{ key: "site_name", value: "Full Storage" }],
    rows: [rec(1), rec(2), rec(3)],
  });
  await f.goto("http://localhost:5188/"); await f.waitForSelector(".login");
  // Fill localStorage to the brim with an old-style saved copy (crate.cache.v1), as older versions did.
  const filled = await f.evaluate((rows) => {
    const make = (n) => JSON.stringify([...rows, { ...rows[0], id: "pad", notes: "x".repeat(n) }]);
    let lo = 0, hi = 20e6;
    while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); try { localStorage.setItem("crate.cache.v1", make(mid)); lo = mid; } catch { hi = mid; } }
    localStorage.setItem("crate.cache.v1", make(lo));
    let roomLeft = true; try { localStorage.setItem("probe", "{\"email\":\"me@example.com\"}"); localStorage.removeItem("probe"); } catch { roomLeft = false; }
    return { chars: lo, roomLeft };
  }, [rec(1), rec(2), rec(3)]);
  check(!filled.roomLeft, `storage filled to the limit with an old saved copy (${(filled.chars / 1e6).toFixed(1)}M characters)`);
  await f.reload(); await f.waitForSelector(".login");
  await f.fill('input[name="email"]', "me@example.com"); await f.fill('input[name="password"]', "owner-pw"); await f.click("#login button");
  await f.waitForSelector(".row");
  check(!(await f.evaluate(() => localStorage.getItem("crate.cache.v1"))), "the old saved copy is moved out of the small storage");
  await f.waitForTimeout(600);
  await f.reload(); await f.waitForTimeout(1500);
  check(await f.locator(".row").count() > 0 && !(await f.locator(".login").count()), "after a reload you're still signed in");
  await f.reload(); await f.waitForTimeout(1500);
  check(await f.locator(".row").count() > 0 && !(await f.locator(".login").count()), "and after another");
  check((await f.evaluate(() => new Promise((ok) => { const r = indexedDB.open("garage-crates"); r.onsuccess = () => { const q = r.result.transaction("kv").objectStore("kv").get("crate.cache.v1"); q.onsuccess = () => ok(Array.isArray(q.result) ? q.result.length : -1); }; }))) === 3, "the saved copy now lives in the browser's database");
}

// ---- covers chosen from a slow source get saved to your own storage
{
  const c = await site({
    rules: true, ownerEmail: "me@example.com",
    users: [{ email: "me@example.com", password: "owner-pw" }],
    settings: [{ key: "site_name", value: "Covers" }],
    rows: [
      rec(1, { title: "Burnin’ In Bordeaux", cover_url: "https://coverartarchive.org/release-group/abc/front", thumb_url: "https://coverartarchive.org/release-group/abc/front-250", cover_locked: true }),
      rec(2, { title: "Poppin’ In Paris", cover_url: "https://coverartarchive.org/release-group/def/front", thumb_url: "https://coverartarchive.org/release-group/def/front-250", cover_locked: true }),
      rec(3, { title: "Moanin’", cover_url: "https://i.discogs.com/abc.jpg", thumb_url: "https://i.discogs.com/abc-150.jpg" }),
    ],
  });
  await c.route(/^https:\/\/(coverartarchive\.org|i\.discogs\.com)\//, (r) => r.abort());
  await c.goto("http://localhost:5188/"); await c.waitForSelector(".login");
  await c.fill('input[name="email"]', "me@example.com"); await c.fill('input[name="password"]', "owner-pw"); await c.click("#login button");
  await c.waitForSelector(".row");
  await c.goto("http://localhost:5188/#/tools"); await c.waitForSelector(".stat-strip");
  check((await c.textContent(".card-row:has(#copy-covers)").catch(() => "")).includes("2 covers loading slowly"), "the Collection page offers to copy the 2 slow covers (not the Discogs one)");
  await c.click("#copy-covers");
  const savedOk = await c.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("Saved 2 covers to your storage."), null, { timeout: 15000 }).then(() => true, () => false); check(savedOk, "both are saved: " + (await c.textContent("#toast")) + " fetches=" + imageFetches.length);
  check(imageFetches.length === 2 && imageFetches.every((u) => u.includes("coverartarchive.org")), "each was downloaded once through the app’s server");
  const covers = await c.evaluate(() => JSON.parse(localStorage.getItem("fake-db")).map((r) => [r.title, r.cover_url, r.thumb_url]));
  check(covers[0][1].startsWith("/covers/") && covers[0][2].startsWith("/covers/") && covers[0][1] !== covers[0][2], "each gets its own full-size copy and a small one for lists");
  check(covers[2][1] === "https://i.discogs.com/abc.jpg", "the Discogs cover is left as it is");
  check(!(await c.locator("#copy-covers").count()), "and the row goes away");
}

// ---- coming back after a while: the saved copy shows at once, while the server and Supabase are slow
{
  const q = await site({
    rules: true, ownerEmail: "me@example.com", delay: 2500,
    users: [{ email: "me@example.com", password: "owner-pw" }],
    settings: [{ key: "site_name", value: "Quick" }],
    rows: [rec(1), rec(2), rec(3)],
  });
  await q.goto("http://localhost:5188/"); await q.waitForSelector(".login");
  await q.fill('input[name="email"]', "me@example.com"); await q.fill('input[name="password"]', "owner-pw"); await q.click("#login button");
  await q.waitForSelector(".row", { timeout: 10000 }); await q.waitForTimeout(600);
  configDelay = 3000;
  // and the Supabase library itself is slow to arrive
  await q.context().route(/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/, async (r) => { await new Promise((ok) => setTimeout(ok, 2000)); r.fulfill({ status: 200, contentType: "text/javascript", body: FAKE_SUPABASE }); });
  const t0 = Date.now();
  await q.reload(); await q.waitForSelector(".row");
  const shownIn = Date.now() - t0;
  check(shownIn < 1500, `records show without waiting for the server or the Supabase library (${shownIn} ms; they take 3 s and 2 s)`);
  check((await q.textContent(".brand h1")) === "Quick", "with the site's name");
  await q.evaluate(() => { document.querySelector(".row").dataset.drawn = "early"; });
  await q.waitForTimeout(7000);   // the server and Supabase answer, nothing has changed
  check(await q.evaluate(() => document.querySelector(".row")?.dataset.drawn === "early"), "when nothing changed, the list isn't redrawn (no flash)");
  await q.evaluate(() => { const l = JSON.parse(localStorage.getItem("fake-db")); l[0].title = "Changed elsewhere"; l[0].updated_at = new Date().toISOString(); localStorage.setItem("fake-db", JSON.stringify(l)); });
  await q.reload(); await q.waitForSelector(".row");
  check(!(await q.textContent("#results")).includes("Changed elsewhere"), "first the saved copy");
  await q.waitForFunction(() => document.querySelector("#results").textContent.includes("Changed elsewhere"), null, { timeout: 12000 }).catch(() => {});
  check((await q.textContent("#results")).includes("Changed elsewhere"), "then the changes, once they arrive");
  configDelay = 0;

  // signed out elsewhere (session gone): back to the sign-in, and no early copy next time
  await q.evaluate(() => localStorage.removeItem("fake-sb-session"));
  await q.reload(); await q.waitForSelector(".login", { timeout: 8000 });
  check(await q.locator(".login").count() === 1, "a device that's no longer signed in gets the sign-in page");
  await q.reload(); await q.waitForTimeout(800);
  check(!(await q.locator(".row").count()), "and the records aren't shown on it any more");

  // no connection at all: the saved copy, read only
  await q.fill('input[name="email"]', "me@example.com"); await q.fill('input[name="password"]', "owner-pw"); await q.click("#login button");
  await q.waitForSelector(".row", { timeout: 10000 }); await q.waitForTimeout(600);
  configDown = true;
  await q.reload(); await q.waitForSelector(".row"); await q.waitForTimeout(3500);
  check(!(await q.locator(".login").count()) && (await q.locator(".row").count()) === 3, "with the server unreachable, the saved copy stays up");
  await q.goto("http://localhost:5188/#/tools"); await q.waitForTimeout(400);
  check((await q.textContent("#overlay")).includes("You’re offline"), "marked as offline");
  configDown = false;
}

// ---- a site set up before owners and guests existed: unchanged
const old = await site({ rules: false, users: [{ email: "me@example.com", password: "pw" }], settings: null, rows: [rec(1)] });
await old.goto("http://localhost:5188/"); await old.waitForSelector(".login");
check(await old.locator('input[name="email"]').count() === 1 && !(await old.locator("#to-guest").count()) && (await old.textContent(".login h1")) === "Garage Crates", "an older site keeps the email sign-in and its name");
await old.fill('input[name="email"]', "me@example.com"); await old.fill('input[name="password"]', "pw"); await old.click("#login button");
await old.waitForSelector(".row");
check(!(await old.textContent("#count")).includes("view only"), "and its owner still has full access");

console.log(errors.length ? "\nERRORS:\n" + errors.join("\n") : "\nno errors");
await b.close(); srv.close();
