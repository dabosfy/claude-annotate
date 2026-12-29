#!/usr/bin/env node
// Annotate — channel server.
//
// One process, three jobs:
//   1. MCP server over stdio (spawned by Claude Code). Declares the `claude/channel`
//      capability so it can PUSH events into the running session, and exposes a few
//      tools (open, progress, done, screenshot, pull, wait, clear, close).
//   2. Local HTTP bridge for the in-page overlay: state sync, Send, SSE for progress.
//   3. Browser driver: launches your installed Chrome through playwright-core with a
//      dedicated profile, injects the overlay on every page, takes the screenshots.
//
// stdout is reserved for JSON-RPC. All logging goes to stderr.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version; // plugin root
const log = (...a) => process.stderr.write(`annotate: ${a.join(" ")}\n`);

const PARENT_PID = process.ppid; // Claude Code. Captured now: it reads as 1 once the parent is gone.
const TOKEN = crypto.randomBytes(18).toString("hex");
const SESSION = TOKEN.slice(0, 8);
// Public id in the session registry: how pages pick this session. Not derived from the token.
const SESSION_ID = crypto.randomBytes(4).toString("hex");
const STARTED_AT = Date.now();
const BINDING = `__claudeAnnotateBridge_${crypto.randomBytes(6).toString("hex")}`; // not derived from the token; the overlay takes it off window before page scripts run
const CACHE_DIR = path.join(os.homedir(), ".cache", "claude-annotate");
const PROFILE_DIR = path.join(CACHE_DIR, "chrome-profile");
const SESSIONS_DIR = path.join(CACHE_DIR, "sessions");
const SHOTS_ROOT = path.join(os.tmpdir(), "claude-annotate");
const SHOTS_DIR = path.join(SHOTS_ROOT, SESSION);
const OVERLAY_SRC = fs.readFileSync(path.join(__dirname, "overlay.js"), "utf8");
const BROWSER_CHANNEL = process.env.ANNOTATE_BROWSER || "chrome"; // chrome | msedge | chromium

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  mode: "channel", // "channel": push into the session. "poll": Claude blocks in annotate_wait.
  pages: new Map(), // url -> { shapes: [], notes: [] }
  nextNote: 1,
  batchSeq: 0,
  batches: [], // { id, dir, content, notes, pages, createdAt, done }
  pending: [], // batches sent but not yet pulled/handled (poll mode + safety net)
  waiters: [],
  listeners: new Set(),
  lastUrl: null,
  sending: false, // one Send (or Clear) at a time; the build takes seconds
  name: cleanName(path.basename(process.cwd())) || "session", // shown in other pages' session pickers
  listening: false, // set by annotate_listen
  targets: new Map(), // url -> session id that page sends to (absent: this session)
};
function cleanName(n) { return String(n || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40); }

let endpoint = null;
let markReady;
const ready = new Promise((r) => (markReady = r));

// ---------------------------------------------------------------------------
// SSE out (server -> overlay)
// ---------------------------------------------------------------------------
function broadcast(obj) {
  const data = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of state.listeners) {
    try { res.write(data); } catch { /* gone */ }
  }
  // Pages on the binding transport long-poll this log instead of holding an EventSource.
  events.push({ seq: ++eventSeq, msg: obj });
  if (events.length > 200) events.splice(0, events.length - 200);
  for (const w of [...pollers]) w();
}
const events = []; // { seq, msg }
let eventSeq = 0;
const pollers = new Set();
async function pollEvents(since, timeoutMs = 25000) {
  // since < 0: a page that just connected. It gets a hello and the current position.
  if (since < 0) return { seq: eventSeq, events: [{ type: "hello", mode: state.mode, totals: totals() }] };
  const pending = () => events.filter((e) => e.seq > since);
  if (!pending().length) {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); pollers.delete(done); resolve(); };
      const t = setTimeout(done, timeoutMs);
      pollers.add(done);
    });
  }
  return { seq: eventSeq, events: pending().map((e) => e.msg) };
}

// The overlay's transport on every page: a CDP binding, so the page never makes a network
// request to the bridge. That is what lets it work on any site: a page's CSP (connect-src)
// and Chrome's local network access rules apply to fetch, not to bindings. The page's own
// scripts can see the binding too, so every call still carries the per-session token.
async function exposeBridge(ctx) {
  await ctx.exposeBinding(BINDING, async (source, call) => {
    try {
      if (!call || call.token !== TOKEN) return { code: 403, body: { ok: false, error: "forbidden" } };
      if (source.frame !== source.page.mainFrame()) return { code: 403, body: { ok: false, error: "main frame only" } };
      const pathname = String(call.path || "").split("?")[0];
      const params = new URL(String(call.path || ""), "http://x").searchParams;
      if (pathname === "/poll") return { code: 200, body: await pollEvents(Number(params.get("since") ?? -1)) };
      const out = await route(String(call.method || "GET"), pathname, params, call.body || {});
      if (Buffer.isBuffer(out.body)) return { code: out.code, png: out.body.toString("base64") };
      return out;
    } catch (e) {
      log(`binding error: ${e.message}`);
      return { code: 500, body: { ok: false, error: e.message } };
    }
  });
}

// ---------------------------------------------------------------------------
// Session registry and peers
// ---------------------------------------------------------------------------
// Every session writes ~/.cache/claude-annotate/sessions/<claude pid>.json (mode 0600, the dir
// 0700): its loopback endpoint, token, id and name. A page's own bridge reads it to list the live
// sessions and to hand a batch to the one the page picked. Tokens never reach the page.
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function readSessions() {
  const out = [];
  for (const f of await fsp.readdir(SESSIONS_DIR).catch(() => [])) {
    if (!f.endsWith(".json")) continue;
    try {
      const j = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, f), "utf8"));
      if (!j.id || !j.endpoint || !j.token || !alive(j.pid)) continue;
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(j.endpoint)) continue; // loopback only, whatever the file says
      out.push(j);
    } catch { /* half-written or foreign file */ }
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}
async function peerCall(id, p, body) {
  const peer = (await readSessions()).find((s) => s.id === id);
  if (!peer) throw new Error("that session is gone");
  const r = await fetch(peer.endpoint + p, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Annot-Token": peer.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `peer ${r.status}`);
  return j;
}
const targetOf = (url) => state.targets.get(url) || SESSION_ID;
async function targetInfo(url) {
  const id = targetOf(url);
  if (id === SESSION_ID) return { id, name: state.name, self: true };
  const peer = (await readSessions()).find((s) => s.id === id);
  return { id, name: peer ? peer.name : "(gone)", self: false, gone: !peer };
}
// The open batch a note number belongs to, newest first, if it came from another session's page.
function relayedFor(n) {
  return [...state.batches].reverse().find((b) => !b.done && b.relayFrom && b.relayFrom.notes.includes(n)) || null;
}
const openRelayed = () => [...state.batches].reverse().find((b) => !b.done && b.relayFrom) || null;
function relayBack(batch, event) {
  return peerCall(batch.relayFrom.session, "/relay", { from: SESSION_ID, batch: batch.relayFrom.batch, event })
    .catch((e) => log(`relay to ${batch.relayFrom.session} failed: ${e.message}`));
}

// ---------------------------------------------------------------------------
// Browser
// ---------------------------------------------------------------------------
let context = null;
let mainPage = null;
let sessionProfile = null;

function bootstrapSource(renderOnly = false) {
  return `window.__CLAUDE_ANNOTATE__ = ${JSON.stringify({ endpoint, token: TOKEN, binding: BINDING, renderOnly, version: VERSION })};\n${OVERLAY_SRC}`;
}

let launching = null;
function ensureBrowser() {
  if (context) return Promise.resolve(context);
  if (!launching) launching = launchBrowser().finally(() => { launching = null; });
  return launching;
}
async function launchBrowser() {
  await ready;
  await fsp.mkdir(PROFILE_DIR, { recursive: true });
  const opts = {
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--window-size=1440,1000", "--no-first-run", "--no-default-browser-check", "--disable-infobars"],
  };
  // Opt-in escape hatch for sites whose CSP allow-lists Trusted Types policy names (the overlay
  // can't render there). It turns CSP off for every page in this window, so it stays off by default.
  if (process.env.ANNOTATE_BYPASS_CSP === "1") opts.bypassCSP = true;
  if (BROWSER_CHANNEL !== "chromium") opts.channel = BROWSER_CHANNEL;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, opts);
  } catch (first) {
    // Usually: another session holds the shared profile. Chrome's message for that varies,
    // so retry on a throwaway profile; a second failure is the real error (no browser).
    sessionProfile = `${PROFILE_DIR}-${SESSION}`;
    await fsp.mkdir(sessionProfile, { recursive: true });
    log(`shared profile launch failed (${String(first.message).split("\n")[0]}), retrying with a session profile`);
    try {
      context = await chromium.launchPersistentContext(sessionProfile, opts);
    } catch (second) {
      throw new Error(
        `Could not launch ${BROWSER_CHANNEL}. Install Google Chrome, or set ANNOTATE_BROWSER=msedge, ` +
          `or run "npx playwright install chromium" and set ANNOTATE_BROWSER=chromium. (${String(second.message).split("\n")[0]})`,
      );
    }
  }
  context.on("close", () => {
    context = null;
    mainPage = null;
    log("browser closed");
  });
  await exposeBridge(context);
  await context.addInitScript(bootstrapSource(false));
  return context;
}

function sameUrl(a, b) {
  try { return new URL(a).href === new URL(b).href; } catch { return a === b; }
}
// Any http(s) page. The overlay only exists in the browser this session launched, and the
// bridge stays on 127.0.0.1 behind the per-session token.
function assertWebUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error("url must be a full http:// or https:// URL"); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("url must start with http:// or https://");
  return u.href;
}

// The user's tab. A second /annotate navigates it in place rather than opening another tab.
async function openUrl(url) {
  url = assertWebUrl(url);
  const ctx = await ensureBrowser();
  const live = ctx.pages().filter((p) => !p.isClosed());
  const page = live.find((p) => sameUrl(p.url(), url)) || (mainPage && !mainPage.isClosed() ? mainPage : null) || live[0] || (await ctx.newPage());
  mainPage = page;
  await page.bringToFront();
  if (!sameUrl(page.url(), url)) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  state.lastUrl = url;
  return page;
}

// A tab that opens behind the user's tab, so Send never pulls focus away. Falls back to a
// normal new tab when the devtools command isn't available.
async function backgroundPage(ctx) {
  const anchor = ctx.pages().find((p) => !p.isClosed());
  if (anchor) {
    try {
      const cdp = await ctx.newCDPSession(anchor);
      const arrival = ctx.waitForEvent("page", { timeout: 5000 });
      await cdp.send("Target.createTarget", { url: "about:blank", newWindow: false, background: true });
      await cdp.detach().catch(() => {});
      return await arrival;
    } catch (e) {
      log(`background tab unavailable (${String(e.message).split("\n")[0]}), using a normal tab`);
    }
  }
  return ctx.newPage();
}

async function pageFor(url, fresh = false) {
  const ctx = await ensureBrowser();
  const live = ctx.pages().filter((p) => !p.isClosed());
  const found = !fresh && live.find((p) => sameUrl(p.url(), url));
  if (found) return { page: found, temp: false };
  const page = await backgroundPage(ctx);
  await page.addInitScript("window.__CLAUDE_ANNOTATE_RENDER_ONLY__ = true;");
  await page.goto(url, { waitUntil: "networkidle", timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => window.__claudeAnnotate && window.__claudeAnnotate.ready, null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(250);
  return { page, temp: true };
}

// A document-space rectangle at the size the tab already has. A full-page capture lays the page
// out again at the whole document's height, which the user sees as the tab resizing; instead
// scroll the rectangle into view, clip it to the viewport (centred when larger), scroll back.
async function shootRect(page, clip, file) {
  const vp = await page.evaluate(() => ({ x: scrollX, y: scrollY, w: innerWidth, h: innerHeight }));
  const w = Math.min(clip.width, vp.w), h = Math.min(clip.height, vp.h);
  const x = Math.round(clip.x + (clip.width - w) / 2), y = Math.round(clip.y + (clip.height - h) / 2);
  const inView = x >= vp.x && y >= vp.y && x + w <= vp.x + vp.w && y + h <= vp.y + vp.h;
  const to = ([l, t]) => { scrollTo({ left: l, top: t, behavior: "instant" }); return [scrollX, scrollY]; };
  const [sx, sy] = inView ? [vp.x, vp.y] : await page.evaluate(to, [x, y]);
  if (!inView) await page.waitForTimeout(60); // let sticky headers and lazy images settle
  try {
    const cx = clampN(x - sx, 0, vp.w - w), cy = clampN(y - sy, 0, vp.h - h); // the scroll stops at the document's edge
    return await shoot(page, { path: file, scale: "css", clip: { x: cx, y: cy, width: w, height: h } });
  } finally {
    if (!inView) await page.evaluate(to, [vp.x, vp.y]).catch(() => {});
  }
}

// Screenshot a page that may be a background tab. If Chrome refuses to paint it, bring it
// forward for the shot and give the user's tab back afterwards.
async function shoot(page, opts) {
  try {
    return await page.screenshot({ ...opts, timeout: 10000 });
  } catch (e) {
    const front = mainPage && !mainPage.isClosed() && mainPage !== page ? mainPage : null;
    await page.bringToFront().catch(() => {});
    try {
      return await page.screenshot({ ...opts, timeout: 30000 });
    } finally {
      if (front) await front.bringToFront().catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Screenshots + batch content
// ---------------------------------------------------------------------------
function bboxOf(item) {
  if (item.kind === "note") return { x: item.x - 24, y: item.y - 24, w: 48 + 200, h: 48 }; // pin + label
  const s = item;
  if (s.type === "pen") {
    const xs = s.points.map((p) => p[0]), ys = s.points.map((p) => p[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }
  if (s.type === "arrow" || s.type === "line") {
    const x = Math.min(s.x1, s.x2), y = Math.min(s.y1, s.y2);
    return { x, y, w: Math.abs(s.x2 - s.x1), h: Math.abs(s.y2 - s.y1) };
  }
  return { x: s.x, y: s.y, w: s.w, h: s.h };
}

const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
function pad(b, p) { return { x: b.x - p, y: b.y - p, w: b.w + 2 * p, h: b.h + 2 * p }; }
function overlaps(a, b) { return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h; }
function union(a, b) {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function clusterItems(pageState, doc) {
  const items = [
    ...pageState.notes.map((n) => ({ kind: "note", ref: n, box: pad(bboxOf({ kind: "note", ...n }), 160) })),
    ...pageState.shapes.map((s) => ({ kind: "shape", ref: s, box: pad(bboxOf(s), 120) })),
  ];
  let clusters = items.map((it) => ({ box: it.box, notes: it.kind === "note" ? [it.ref] : [], shapes: it.kind === "shape" ? [it.ref] : [] }));
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (overlaps(clusters[i].box, clusters[j].box)) {
          clusters[i] = { box: union(clusters[i].box, clusters[j].box), notes: [...clusters[i].notes, ...clusters[j].notes], shapes: [...clusters[i].shapes, ...clusters[j].shapes] };
          clusters.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  // Minimum useful size, then clamp to the document.
  return clusters.map((c) => {
    let { x, y, w, h } = c.box;
    const minW = 720, minH = 440;
    if (w < minW) { x -= (minW - w) / 2; w = minW; }
    if (h < minH) { y -= (minH - h) / 2; h = minH; }
    w = Math.round(Math.min(w, doc.w)); h = Math.round(Math.min(h, doc.h));
    x = Math.round(clampN(x, 0, doc.w - w)); y = Math.round(clampN(y, 0, doc.h - h));
    return { ...c, clip: { x, y, width: Math.max(1, w), height: Math.max(1, h) } };
  });
}

const short = (t, n) => (t && t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t);
function fmtEl(ctx) {
  if (!ctx) return "(no element under it)";
  const t = ctx.text ? `  "${short(ctx.text, 70)}"` : "";
  return `<${ctx.selector}>${t}  at ${ctx.rect[0]},${ctx.rect[1]} size ${ctx.rect[2]}×${ctx.rect[3]}`;
}
function fmtCtx(ctx, indent = "") {
  if (!ctx) return `${indent}on: (nothing under it)\n`;
  let out = `${indent}on: ${fmtEl(ctx)}\n`;
  if (ctx.chain) out += `${indent}in: ${ctx.chain}\n`;
  if (ctx.react && ctx.react.components && ctx.react.components.length) out += `${indent}component: ${ctx.react.components.join(" ‹ ")}\n`;
  if (ctx.react && ctx.react.source) out += `${indent}source: ${ctx.react.source}\n`;
  if (ctx.inside && ctx.inside.length) out += `${indent}contains: ${ctx.inside.join("; ")}\n`;
  return out;
}
function shapeWord(s) {
  const target = s.ctx ? `<${s.ctx.selector}>${s.ctx.text ? ` "${short(s.ctx.text, 36)}"` : ""}` : "nothing in particular";
  const verb = { pen: "stroke around", arrow: "arrow →", line: "line along", rect: "box around", ellipse: "circle around" }[s.type] || s.type;
  return `${s.color} ${verb} ${target}`;
}

function renderContent(batch, sections) {
  const totalNotes = sections.reduce((n, s) => n + s.pageState.notes.length, 0);
  const totalShapes = sections.reduce((n, s) => n + s.pageState.shapes.length, 0);
  let out = `Browser annotations · batch ${batch.id} · ${sections.length} page${sections.length === 1 ? "" : "s"} · ${totalNotes} note${totalNotes === 1 ? "" : "s"} · ${totalShapes} mark${totalShapes === 1 ? "" : "s"}\n`;
  out += `Read the PNGs, then annotate_progress(note, working|done|skipped) per note and annotate_done(summary) at the end.\n`;
  sections.forEach((sec, i) => {
    out += `\n## Page ${i + 1} of ${sections.length} — ${sec.url}\n`;
    out += `viewport ${sec.viewport.width}×${sec.viewport.height} · document ${sec.doc.w}×${sec.doc.h}\n`;
    out += `overview (${sec.fullPage ? "full page, tall" : "the visible window"}): ${sec.fullPath}\n`;
    const sortedNotes = [...sec.pageState.notes].sort((a, b) => a.n - b.n);
    for (const note of sortedNotes) {
      const cluster = sec.shots.find((c) => c.notes.includes(note));
      out += `\n### Note ${note.n} — "${note.text.replace(/\s+/g, " ").trim()}"\n`;
      if (cluster) out += `crop: ${cluster.path}  (region ${cluster.clip.x},${cluster.clip.y} → ${cluster.clip.width}×${cluster.clip.height})\n`;
      out += `pin at ${Math.round(note.x)},${Math.round(note.y)} · ${note.color}\n`;
      out += fmtCtx(note.ctx);
      if (cluster && cluster.shapes.length) {
        out += `marks here: ${cluster.shapes.map(shapeWord).join("; ")}\n`;
      }
    }
    const orphanClusters = sec.shots.filter((c) => c.notes.length === 0 && c.shapes.length);
    if (orphanClusters.length) {
      out += `\n### Marks without a note (page ${i + 1})\n`;
      for (const c of orphanClusters) {
        out += `crop: ${c.path}  (region ${c.clip.x},${c.clip.y} → ${c.clip.width}×${c.clip.height})\n`;
        for (const s of c.shapes) {
          out += `- ${shapeWord(s)}\n`;
          out += fmtCtx(s.ctx, "  ");
        }
      }
    }
  });
  return out;
}

// The user's tab as they see it, with the overlay in capture mode (no toolbar, notes expanded).
async function snapshotPage(url) {
  const { page, temp } = await pageFor(url);
  try {
    await page.evaluate(() => window.__claudeAnnotate && window.__claudeAnnotate.capture(true));
    await page.waitForTimeout(80);
    return await shoot(page, { fullPage: temp, scale: "css", type: "png" });
  } finally {
    await page.evaluate(() => window.__claudeAnnotate && window.__claudeAnnotate.capture(false)).catch(() => {});
    if (temp) await page.close().catch(() => {});
  }
}

async function buildBatch(target = SESSION_ID) {
  // Snapshot: a PUT /state during the build replaces the live arrays.
  const pages = [...state.pages.entries()]
    // Only what hasn't gone out yet: an earlier batch may have gone to another session, and resending it would mix them.
    .map(([url, p]) => [url, { shapes: p.shapes.filter((s) => !s.batch && (s.type !== "pen" || (Array.isArray(s.points) && s.points.length > 1))), notes: p.notes.filter((n) => !n.batch) }])
    .filter(([url, p]) => (p.shapes.length || p.notes.length) && targetOf(url) === target);
  if (!pages.length) throw new Error("Nothing to send yet.");
  const id = ++state.batchSeq;
  const dir = path.join(SHOTS_DIR, `batch-${id}`);
  await fsp.mkdir(dir, { recursive: true });
  const sections = [];
  let pi = 0;
  for (const [url, pageState] of pages) {
    pi++;
    const { page, temp } = await pageFor(url);
    try {
      await page.evaluate(() => window.__claudeAnnotate && window.__claudeAnnotate.capture(true));
      await page.waitForTimeout(80);
      const viewport = page.viewportSize() || (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
      const doc = await page.evaluate(() => ({
        w: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),
        h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
      }));
      const fullPath = path.join(dir, `p${pi}-page.png`);
      // The user's own tab: what they see, at its size. A background tab nobody sees can be laid out full height.
      await shoot(page, { path: fullPath, fullPage: temp, scale: "css" });
      const clusters = clusterItems(pageState, doc);
      const shots = [];
      for (const [ci, c] of clusters.entries()) {
        const p = path.join(dir, `p${pi}-crop${ci + 1}.png`);
        await shootRect(page, c.clip, p);
        shots.push({ ...c, path: p });
      }
      sections.push({ url, viewport, doc, fullPath, fullPage: temp, shots, pageState });
    } finally {
      await page.evaluate(() => window.__claudeAnnotate && window.__claudeAnnotate.capture(false)).catch(() => {});
      if (temp) await page.close().catch(() => {});
    }
  }
  const batch = {
    id, dir,
    notes: sections.reduce((n, s) => n + s.pageState.notes.length, 0),
    pages: sections.length,
    createdAt: Date.now(),
    done: false,
    noteNums: sections.flatMap((s) => s.pageState.notes.map((n) => n.n)),
  };
  batch.content = renderContent(batch, sections);
  // Mark what went out as sent, on the live objects (they may have been replaced during the build).
  for (const [url, snap] of pages) {
    const live = state.pages.get(url);
    if (!live) continue;
    const ids = new Set([...snap.notes, ...snap.shapes].map((x) => x.id));
    for (const n of live.notes) if (ids.has(n.id) && !n.batch) { n.batch = id; if (!n.status || n.status === "draft") n.status = "pending"; }
    for (const sh of live.shapes) if (ids.has(sh.id) && !sh.batch) sh.batch = id;
  }
  return batch;
}
// A batch that could not be handed over: its marks go back to unsent.
function unsend(batch) {
  for (const [, p] of state.pages) {
    for (const n of p.notes) if (n.batch === batch.id) { delete n.batch; n.status = "draft"; }
    for (const sh of p.shapes) if (sh.batch === batch.id) delete sh.batch;
  }
  state.batches = state.batches.filter((b) => b !== batch);
  return removeBatchFiles(batch);
}

async function deliver(batch) {
  state.batches.push(batch);
  state.pending.push(batch);
  let pushed = false;
  if (state.mode === "channel") {
    try {
      await mcp.notification({
        method: "notifications/claude/channel",
        params: {
          content: batch.content,
          meta: { batch: String(batch.id), notes: String(batch.notes), pages: String(batch.pages) },
        },
      });
      pushed = true;
    } catch (e) {
      log(`channel push failed: ${e.message}`);
    }
  }
  const waiters = state.waiters.splice(0);
  if (waiters.length) { takePending(batch); for (const w of waiters) w(batch); }
  return pushed;
}

function takePending(batch) { state.pending = state.pending.filter((b) => b !== batch); return batch; }

async function removeBatchFiles(batch) {
  if (!batch || !batch.dir) return;
  await fsp.rm(batch.dir, { recursive: true, force: true }).catch(() => {});
}

async function clearAll() {
  state.pages.clear();
  state.nextNote = 1;
  state.pending = [];
  for (const b of state.batches) await removeBatchFiles(b);
  state.batches = [];
  broadcast({ type: "clear" });
}

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------
const INSTRUCTIONS = [
  "The 'annotate' channel carries visual feedback the user draws on a live localhost page.",
  "Events arrive as <channel source=\"...annotate\" batch=\"N\" notes=\"K\" pages=\"P\">: a list of pages, numbered notes (with the user's text, the element under the pin, its React component chain and source when known), marks (strokes, arrows, lines, boxes, circles), and PNG paths.",
  "When one arrives: Read every PNG path listed (the crops first, the overview for context). Then for each note in order call annotate_progress(note, \"working\"), change the code, and call annotate_progress(note, \"done\", <one short line>) or (note, \"skipped\", <why>). Marks without a note describe what they point at: act on them too. If the dev server hot-reloads you may call annotate_screenshot to check the result. Finish with annotate_done(summary): it shows the summary on the page and removes the temporary screenshots.",
  "Say one short line in the terminal when you start on a batch and one when you finish. The user is watching the page, not the terminal.",
  "A batch may come from a page open in another session's browser (its first line says so): handle it the same way; progress and done go back to that page.",
  "If the session was started without the channel flag, nothing is pushed: use annotate_pull after the user says they hit Send, or run the loop with annotate_wait in poll mode.",
].join(" ");

const mcp = new Server(
  { name: "annotate", version: VERSION },
  { capabilities: { experimental: { "claude/channel": {} }, tools: {} }, instructions: INSTRUCTIONS },
);

const TOOLS = [
  {
    name: "annotate_open",
    description: "Open a URL in the annotation browser with the drawing and note tools ready. Reuses the open browser. Returns when the page is loaded. delivery: 'channel' (default, events are pushed into this session when the user hits Send) or 'poll' (you must call annotate_wait).",
    inputSchema: { type: "object", properties: { url: { type: "string" }, delivery: { type: "string", enum: ["channel", "poll"] } }, required: ["url"] },
  },
  {
    name: "annotate_listen",
    description: "Register this session for pages in any annotate browser (other sessions' too) under a name, and set how batches arrive. name: what the page's session picker shows (default: the folder name). delivery: 'channel' (default) or 'poll' (then call annotate_wait).",
    inputSchema: { type: "object", properties: { name: { type: "string" }, delivery: { type: "string", enum: ["channel", "poll"] } } },
  },
  {
    name: "annotate_progress",
    description: "Report progress on one note so the user sees it on the page. status: working | done | skipped. message: one short line (what changed, or why skipped).",
    inputSchema: { type: "object", properties: { note: { type: "integer" }, status: { type: "string", enum: ["working", "done", "skipped"] }, message: { type: "string" } }, required: ["note", "status"] },
  },
  {
    name: "annotate_done",
    description: "Call once the whole batch is handled. Shows the summary on the page, marks every remaining note done, and deletes the batch's temporary screenshots.",
    inputSchema: { type: "object", properties: { summary: { type: "string" }, batch: { type: "integer" } }, required: ["summary"] },
  },
  {
    name: "annotate_reply",
    description: "Show a short message as a toast on the annotated page (for questions or notes to the user while you work).",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "annotate_screenshot",
    description: "Take a screenshot of the annotation browser to verify a change. Returns the image inline and the file path. Optional url (rendered in a background tab, the user's tab stays where it is), full (full page, rendered in a background tab so the user's tab is never resized), selector (clip to an element), chrome (keep the annotation toolbar visible, off by default).",
    inputSchema: { type: "object", properties: { url: { type: "string" }, full: { type: "boolean" }, selector: { type: "string" }, chrome: { type: "boolean" } } },
  },
  {
    name: "annotate_pull",
    description: "Return the latest batch of annotations that was sent but not yet handled (safety net if the channel event did not arrive, or for poll mode).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "annotate_wait",
    description: "Poll mode: block until the user hits Send, then return that batch. Returns {status:'timeout'} after timeout_s (default 1500, max 1700): call it again. Returns {status:'closed'} when the browser was closed.",
    inputSchema: { type: "object", properties: { timeout_s: { type: "integer" } } },
  },
  {
    name: "annotate_clear",
    description: "Remove every annotation on every page and delete temporary screenshots. Same as the Clear button.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "annotate_close",
    description: "Close the annotation browser and clean up.",
    inputSchema: { type: "object", properties: {} },
  },
];

if (process.env.ANNOTATE_DEBUG === "1") {
  TOOLS.push({
    name: "annotate_debug",
    description: "Development only. Drive the annotation browser: mouse ops [[move|down|up|click|wheel, x, y]...], keys to press, text to type, and/or JS to evaluate in the page.",
    inputSchema: { type: "object", properties: { mouse: { type: "array" }, keys: { type: "array" }, type: { type: "string" }, eval: { type: "string" }, viewport: { type: "object" } } },
  });
}

const text = (t) => ({ content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t, null, 2) }] });

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = req.params.arguments || {};
  switch (req.params.name) {
    case "annotate_listen": {
      if (args.name) state.name = cleanName(args.name) || state.name;
      if (args.delivery === "poll" || args.delivery === "channel") state.mode = args.delivery;
      state.listening = true;
      await writeSessionFile();
      return text({ ok: true, id: SESSION_ID, name: state.name, delivery: state.mode, note: "Pages in any annotate browser can now pick this session by name. " + (state.mode === "poll" ? "Call annotate_wait now." : "Batches arrive as channel events.") });
    }
    case "annotate_open": {
      const url = String(args.url || "").trim();
      state.mode = args.delivery === "poll" ? "poll" : "channel";
      await openUrl(url);
      broadcast({ type: "hello", mode: state.mode });
      return text({
        ok: true,
        url,
        delivery: state.mode,
        note: state.mode === "channel"
          ? "Tools are on the page. Do not poll: a channel event arrives here when the user hits Send. If the user says they sent and nothing arrived, call annotate_pull."
          : "Tools are on the page. Call annotate_wait now and process what it returns; call it again after annotate_done.",
      });
    }
    case "annotate_progress": {
      const n = Number(args.note);
      const status = String(args.status);
      const message = String(args.message || "").trim();
      const rb = relayedFor(n);
      if (rb) { await relayBack(rb, { type: "progress", n, status, message }); return text("ok"); }
      for (const [, p] of state.pages) for (const note of p.notes) if (note.n === n) { note.status = status; note.result = message; }
      broadcast({ type: "progress", n, status, message });
      return text("ok");
    }
    case "annotate_done": {
      const summary = String(args.summary || "").trim();
      // Without an id: the oldest batch still open, never a newer one Claude hasn't read yet.
      const batch = args.batch ? state.batches.find((b) => b.id === Number(args.batch) && !b.remote) : state.batches.find((b) => !b.done && !b.remote); // remote: sent to another session, closed by it
      if (batch && batch.relayFrom) {
        batch.done = true;
        takePending(batch);
        await relayBack(batch, { type: "done", summary });
        return text("ok");
      }
      if (batch) {
        for (const [, p] of state.pages) for (const note of p.notes) if (note.batch === batch.id && (note.status === "pending" || note.status === "working")) note.status = "done";
        batch.done = true;
        await removeBatchFiles(batch);
        takePending(batch);
      }
      broadcast({ type: "done", summary, batch: batch ? batch.id : null });
      return text("ok");
    }
    case "annotate_reply": {
      const oldest = state.batches.find((b) => !b.done && !b.remote);
      if (oldest && oldest.relayFrom) { await relayBack(oldest, { type: "toast", text: String(args.text || "").trim() }); return text("shown"); }
      broadcast({ type: "toast", text: String(args.text || "").trim() });
      return text("shown");
    }
    case "annotate_screenshot": {
      // A url renders in a tab behind the user's (or reuses one already on it): never navigate the tab they're annotating.
      let { page, temp } = args.url ? await pageFor(assertWebUrl(String(args.url))) : { page: mainPage && !mainPage.isClosed() ? mainPage : null, temp: false };
      // full on the user's tab would resize it for the capture: render a copy behind it instead
      if (page && args.full && !temp) ({ page, temp } = await pageFor(page.url(), true));
      if (!page) throw new Error("No page open. Pass a url.");
      await fsp.mkdir(SHOTS_DIR, { recursive: true });
      const file = path.join(SHOTS_DIR, `verify-${Date.now()}.png`);
      if (!args.chrome) await page.evaluate(() => window.__claudeAnnotate && window.__claudeAnnotate.capture(true)).catch(() => {});
      let buf;
      try {
        if (args.selector) {
          const el = page.locator(String(args.selector)).first();
          buf = await el.screenshot({ path: file, scale: "css" });
        } else {
          buf = await shoot(page, { path: file, fullPage: !!args.full, scale: "css" });
        }
      } finally {
        await page.evaluate(() => window.__claudeAnnotate && window.__claudeAnnotate.capture(false)).catch(() => {});
        if (temp) await page.close().catch(() => {});
      }
      return { content: [{ type: "text", text: `saved ${file}` }, { type: "image", data: buf.toString("base64"), mimeType: "image/png" }] };
    }
    case "annotate_pull": {
      const b = state.pending[0];
      if (!b) return text({ status: "empty", hint: "Nothing waiting. Ask the user to hit Send to Claude on the page." });
      return text(takePending(b).content);
    }
    case "annotate_wait": {
      if (state.pending[0]) return text(takePending(state.pending[0]).content);
      if (!context) return text({ status: "closed" });
      const timeoutS = Math.min(Math.max(Number(args.timeout_s) || 1500, 5), 1700);
      const batch = await new Promise((resolve) => {
        const waiter = (b) => { clearTimeout(t); resolve(b); };
        state.waiters.push(waiter);
        const t = setTimeout(() => {
          state.waiters = state.waiters.filter((w) => w !== waiter);
          resolve(null);
        }, timeoutS * 1000);
      });
      if (!batch) return text({ status: context ? "timeout" : "closed", hint: "Call annotate_wait again." });
      return text(batch.content);
    }
    case "annotate_clear": {
      await clearAll();
      return text("cleared");
    }
    case "annotate_close": {
      if (context) await context.close().catch(() => {});
      context = null; mainPage = null;
      return text("closed");
    }
    case "annotate_debug": {
      if (process.env.ANNOTATE_DEBUG !== "1") throw new Error("unknown tool");
      const page = mainPage;
      if (!page) throw new Error("no page");
      if (args.viewport) await page.setViewportSize(args.viewport);
      for (const [op, x, y] of args.mouse || []) {
        if (op === "move") await page.mouse.move(x, y, { steps: 10 });
        else if (op === "down") { if (x != null && y != null) await page.mouse.move(x, y); await page.mouse.down(); }
        else if (op === "up") { if (x != null && y != null) await page.mouse.move(x, y, { steps: 2 }); await page.mouse.up(); }
        else if (op === "click") await page.mouse.click(x, y);
        else if (op === "wheel") await page.mouse.wheel(x, y);
        await page.waitForTimeout(40);
      }
      for (const k of args.keys || []) { await page.keyboard.press(k); await page.waitForTimeout(40); }
      if (args.type) await page.keyboard.type(String(args.type), { delay: 8 });
      let out = "ok";
      if (args.eval) out = await page.evaluate(String(args.eval));
      return text(out == null ? "ok" : out);
    }
    default:
      throw new Error(`unknown tool: ${req.params.name}`);
  }
});

// ---------------------------------------------------------------------------
// HTTP bridge (overlay <-> server)
// ---------------------------------------------------------------------------
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Annot-Token",
};
const json = (res, code, obj) => { res.writeHead(code, { ...CORS, "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((resolve, reject) => {
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 8e6) { req.destroy(); reject(new Error("too large")); } });
  req.on("end", () => resolve(body));
  req.on("error", reject);
});

function pageState(url) {
  if (!state.pages.has(url)) state.pages.set(url, { shapes: [], notes: [] });
  return state.pages.get(url);
}
function totals() {
  let notes = 0, shapes = 0, pages = 0, unsent = 0, open = 0;
  for (const [, p] of state.pages) {
    if (!p.notes.length && !p.shapes.length) continue;
    pages++; notes += p.notes.length; shapes += p.shapes.length;
    unsent += p.notes.filter((n) => !n.batch).length + p.shapes.filter((s) => !s.batch).length;
    open += p.notes.filter((n) => n.batch && (n.status === "pending" || n.status === "working")).length;
  }
  return { notes, shapes, pages, unsent, open, batches: state.batches.length };
}

// One router for both transports: the HTTP bridge (localhost pages, the edit hook) and the
// in-browser binding (every page; see exposeBridge). Returns { code, body }, body is an object or a PNG Buffer.
async function route(method, pathname, params, body) {
  if (method === "GET" && pathname === "/state") {
    const page = params.get("url") || "";
    const p = state.pages.get(page) || { shapes: [], notes: [] };
    return { code: 200, body: { ok: true, shapes: p.shapes, notes: p.notes, totals: totals(), mode: state.mode } };
  }
  if (method === "PUT" && pathname === "/state") {
    const page = String(body.url || "");
    if (!page) return { code: 400, body: { ok: false, error: "url required" } };
    const p = pageState(page);
    p.shapes = Array.isArray(body.shapes) ? body.shapes.slice(0, 500) : [];
    p.notes = Array.isArray(body.notes) ? body.notes.slice(0, 200) : [];
    for (const n of p.notes) if (n.n >= state.nextNote) state.nextNote = n.n + 1;
    return { code: 200, body: { ok: true, totals: totals() } };
  }
  if (method === "POST" && pathname === "/note/next") {
    return { code: 200, body: { ok: true, n: state.nextNote++ } };
  }
  if (method === "GET" && pathname === "/sessions") {
    const list = (await readSessions()).map((x) => ({ id: x.id, name: x.name, cwd: x.cwd, listening: !!x.listening, self: x.id === SESSION_ID }));
    return { code: 200, body: { ok: true, self: SESSION_ID, sessions: list } };
  }
  if (method === "GET" && pathname === "/target") {
    return { code: 200, body: { ok: true, target: await targetInfo(params.get("url") || "") } };
  }
  if (method === "PUT" && pathname === "/target") {
    const page = String(body.url || ""), id = String(body.target || "");
    if (!page || !id) return { code: 400, body: { ok: false, error: "url and target required" } };
    if (id !== SESSION_ID && !(await readSessions()).some((x) => x.id === id)) return { code: 404, body: { ok: false, error: "no such session" } };
    if (id === SESSION_ID) state.targets.delete(page); else state.targets.set(page, id);
    return { code: 200, body: { ok: true, target: await targetInfo(page) } };
  }
  if (method === "POST" && pathname === "/deliver") {
    // A batch built by another session's browser, for this session's Claude. Files stay with the origin.
    const from = String(body.from || ""), b = body.batch || {};
    if (!from || !b.content) return { code: 400, body: { ok: false, error: "bad batch" } };
    const batch = {
      id: ++state.batchSeq, dir: null, notes: Number(b.notes) || 0, pages: Number(b.pages) || 0, createdAt: Date.now(), done: false,
      relayFrom: { session: from, batch: Number(b.id), notes: (b.noteNums || []).map(Number) },
    };
    batch.content = `From a page in session "${cleanName(body.fromName) || from}" (its browser). Handle it like any batch; progress goes back to that page.\n` + String(b.content).replace(/^Browser annotations · batch \d+/, `Browser annotations · batch ${batch.id}`);
    const pushed = await deliver(batch);
    log(`batch ${batch.id} from session ${from}: ${batch.notes} notes → ${pushed ? "written to the channel" : state.mode === "poll" ? "handed to waiter" : "queued (pull)"}`);
    return { code: 200, body: { ok: true, batch: batch.id, pushed, mode: state.mode } };
  }
  if (method === "POST" && pathname === "/relay") {
    // Progress from the session that is handling a batch this browser sent.
    const ev = body.event || {}, batch = state.batches.find((x) => x.id === Number(body.batch) && x.remote === String(body.from || ""));
    if (!batch) return { code: 404, body: { ok: false, error: "no such batch" } };
    if (ev.type === "progress") {
      const n = Number(ev.n), status = String(ev.status), message = String(ev.message || "").slice(0, 300);
      if (!batch.noteNums.includes(n)) return { code: 400, body: { ok: false, error: "note not in batch" } };
      for (const [, p] of state.pages) for (const note of p.notes) if (note.n === n && note.batch === batch.id) { note.status = status; note.result = message; }
      broadcast({ type: "progress", n, status, message });
    } else if (ev.type === "done") {
      for (const [, p] of state.pages) for (const note of p.notes) if (note.batch === batch.id && (note.status === "pending" || note.status === "working")) note.status = "done";
      batch.done = true;
      await removeBatchFiles(batch);
      broadcast({ type: "done", summary: String(ev.summary || "").slice(0, 500), batch: batch.id });
    } else if (ev.type === "toast" || ev.type === "status") {
      broadcast({ type: ev.type, text: String(ev.text || "").slice(0, 300) });
    }
    return { code: 200, body: { ok: true } };
  }
  if (method === "POST" && pathname === "/send") {
    if (state.sending) return { code: 409, body: { ok: false, error: "busy" } };
    state.sending = true;
    try {
      const target = targetOf(String(body.url || state.lastUrl || ""));
      let batch;
      try { batch = await buildBatch(target); } catch (e) { return { code: 400, body: { ok: false, error: e.message } }; }
      if (target !== SESSION_ID) {
        // Built here (this browser has the page), handled there. Files stay until that session says done.
        const info = await targetInfo(String(body.url || ""));
        batch.remote = target;
        state.batches.push(batch);
        try {
          const r = await peerCall(target, "/deliver", { from: SESSION_ID, fromName: state.name, batch: { id: batch.id, notes: batch.notes, pages: batch.pages, noteNums: batch.noteNums, content: batch.content } });
          log(`batch ${batch.id}: ${batch.notes} notes → session ${info.name} (${target}), its batch ${r.batch}`);
          broadcast({ type: "sent", batch: batch.id, notes: batch.notes, pages: batch.pages, pushed: !!r.pushed, mode: r.mode, to: info.name });
          return { code: 200, body: { ok: true, batch: batch.id, notes: batch.notes, pages: batch.pages, pushed: !!r.pushed, mode: r.mode, to: info.name, totals: totals() } };
        } catch (e) {
          await unsend(batch);
          return { code: 502, body: { ok: false, error: `couldn't reach session ${info.name}: ${e.message}` } };
        }
      }
      const pushed = await deliver(batch);
      log(`batch ${batch.id}: ${batch.notes} notes on ${batch.pages} page(s) → ${pushed ? "written to the channel" : state.mode === "poll" ? "handed to waiter" : "queued (pull)"}`);
      broadcast({ type: "sent", batch: batch.id, notes: batch.notes, pages: batch.pages, pushed, mode: state.mode });
      return { code: 200, body: { ok: true, batch: batch.id, notes: batch.notes, pages: batch.pages, pushed, mode: state.mode, to: state.name, totals: totals() } };
    } finally {
      state.sending = false;
    }
  }
  if (method === "POST" && pathname === "/copy") {
    // One PNG of the page as the user sees it, marks and notes included, for the overlay's Copy button.
    const page = String(body.url || "");
    if (!page) return { code: 400, body: { ok: false, error: "url required" } };
    try { return { code: 200, body: await snapshotPage(page) }; } catch (e) { return { code: 500, body: { ok: false, error: e.message } }; }
  }
  if (method === "POST" && pathname === "/status") {
    broadcast({ type: "status", text: String(body.text || "").slice(0, 200) });
    const rb = openRelayed(); // the edit hook fires here; the page that asked lives in another browser
    if (rb) relayBack(rb, { type: "status", text: String(body.text || "").slice(0, 200) });
    return { code: 200, body: { ok: true } };
  }
  if (method === "POST" && pathname === "/clear") {
    if (state.sending) return { code: 409, body: { ok: false, error: "busy" } };
    await clearAll();
    return { code: 200, body: { ok: true } };
  }
  return { code: 404, body: { ok: false, error: "not found" } };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "OPTIONS") { res.writeHead(204, CORS); return res.end(); }
    // EventSource cannot set headers, so /events alone may carry the token in the query.
    const token = req.headers["x-annot-token"] || (url.pathname === "/events" ? url.searchParams.get("t") : null);
    if (token !== TOKEN) return json(res, 403, { ok: false, error: "forbidden" });

    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(`: connected\n\n`);
      res.write(`data: ${JSON.stringify({ type: "hello", mode: state.mode, totals: totals() })}\n\n`);
      state.listeners.add(res);
      const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* gone */ } }, 20000);
      req.on("close", () => { clearInterval(ping); state.listeners.delete(res); });
      return;
    }
    const raw = req.method === "GET" ? "" : await readBody(req);
    const out = await route(req.method, url.pathname, url.searchParams, JSON.parse(raw || "{}"));
    if (Buffer.isBuffer(out.body)) {
      res.writeHead(out.code, { ...CORS, "Content-Type": "image/png", "Cache-Control": "no-store" });
      return res.end(out.body);
    }
    return json(res, out.code, out.body);
  } catch (e) {
    log(`http error: ${e.message}`);
    return json(res, 500, { ok: false, error: e.message });
  }
});

server.on("error", (e) => log(`http server error: ${e}`));

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------
async function writeSessionFile() {
  await fsp.mkdir(SESSIONS_DIR, { recursive: true, mode: 0o700 });
  await fsp.chmod(SESSIONS_DIR, 0o700).catch(() => {});
  // Prune files whose owning process is gone.
  for (const f of await fsp.readdir(SESSIONS_DIR).catch(() => [])) {
    const pid = Number(f.replace(/\.json$/, ""));
    if (!pid) continue;
    try { process.kill(pid, 0); } catch { await fsp.rm(path.join(SESSIONS_DIR, f), { force: true }).catch(() => {}); }
  }
  const file = path.join(SESSIONS_DIR, `${PARENT_PID}.json`);
  const tmp = `${file}.${process.pid}.tmp`; // write then rename: readers never see half a file
  await fsp.writeFile(tmp, JSON.stringify({ endpoint, token: TOKEN, pid: process.pid, id: SESSION_ID, name: state.name, cwd: process.cwd(), listening: state.listening, startedAt: STARTED_AT }), { mode: 0o600 });
  await fsp.rename(tmp, file);
}


let cleaned = false;
function cleanupSync() {
  if (cleaned) return;
  cleaned = true;
  try { fs.rmSync(SHOTS_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  if (sessionProfile) { try { fs.rmSync(sessionProfile, { recursive: true, force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(path.join(SESSIONS_DIR, `${PARENT_PID}.json`), { force: true }); } catch { /* ignore */ }
}
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 3000).unref(); // a wedged Chrome must not keep an orphan alive
  if (context) await context.close().catch(() => {});
  cleanupSync();
  process.exit(0);
}
process.on("unhandledRejection", (e) => log(`unhandled: ${e && e.stack ? e.stack.split("\n")[0] : e}`));
process.on("exit", cleanupSync);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
process.stdin.on("end", shutdown); // Claude Code went away
setInterval(() => { try { process.kill(PARENT_PID, 0); } catch { shutdown(); } }, 5000).unref();

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------
await mcp.connect(new StdioServerTransport());
server.listen(0, "127.0.0.1", async () => {
  endpoint = `http://127.0.0.1:${server.address().port}`;
  markReady();
  await writeSessionFile().catch((e) => log(`session file: ${e.message}`));
  log(`v${VERSION} ready at ${endpoint}`);
});
