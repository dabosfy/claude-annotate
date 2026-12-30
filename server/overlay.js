/* Annotate — in-page overlay.
 *
 * Injected into every page of the annotation browser before the page's own scripts run, in an
 * isolated world (the way a browser extension's content script runs): it shares the DOM with the
 * page but not its JavaScript, so page scripts can't see the config, the bridge or this code.
 * Remote mode (/annotate remote): a bookmarklet loads it into the real page in the person's own
 * browser, from the gateway. Marks stay in this page until Send. The first Send on a site opens
 * the gateway's own window, where the person connects this origin; Send then posts straight to the
 * gateway with that site's token.
 * Everything lives in a Shadow DOM on a host appended to <html>, so the page's CSS never touches it and ours
 * never leaks out. Document coordinates everywhere, so marks stay put while scrolling.
 *
 * ponytail: marks assume the window is the scroller. A page that scrolls <body> or a wrapper
 * instead of the viewport keeps scrollX/Y at 0 and pins stick to the viewport. Upgrade path:
 * anchor each mark to the nearest scroll container of its element.
 */
(() => {
  if (window.top !== window) return; // never inside iframes
  // __CA_CFG is a local of the script that wraps this file (server/index.mjs), never a window property.
  const CFG = typeof __CA_CFG !== "undefined" ? __CA_CFG : null; // eslint-disable-line no-undef
  if (!CFG || window.__claudeAnnotate) return;
  const F = window.fetch.bind(window);
  // The server's devtools binding, present only in this isolated world: the transport on any site
  // (no network request, so no CSP or local network access check, and nothing the page can reach).
  const BRIDGE = CFG.binding && typeof window[CFG.binding] === "function" ? window[CFG.binding] : null;
  if (CFG.binding) { try { delete window[CFG.binding]; } catch { /* only this world sees it */ } }
  // Sites that enforce Trusted Types reject plain strings in innerHTML. Our markup is built from
  // escaped values, so a pass-through policy is enough. A site that allow-lists policy names
  // blocks this one; then innerHTML throws there and the overlay cannot draw on that site.
  const TT = (() => { try { return window.trustedTypes && window.trustedTypes.createPolicy("claude-annotate", { createHTML: (x) => x }); } catch { return null; } })();
  const th = (x) => (TT ? TT.createHTML(x) : x);
  const RENDER_ONLY = !!CFG.renderOnly;

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------
  const INKS = [
    { id: "pink", hex: "#FF4D8D", dark: "#2A0A17" },
    { id: "sun", hex: "#FFD23F", dark: "#2B2206" },
    { id: "cyan", hex: "#35D7FF", dark: "#062530" },
    { id: "lime", hex: "#9BFF4D", dark: "#142A05" },
  ];
  const TOOLS = ["pen", "arrow", "line", "rect", "ellipse", "note", "select"];
  const KEYS = { p: "pen", a: "arrow", l: "line", r: "rect", e: "ellipse", n: "note", s: "select" };
  const ICON = {
    hand: '<path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
    pen: '<path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
    arrow: '<path d="M5 19 19 5"/><path d="M9 5h10v10"/>',
    line: '<path d="M5 19 19 5"/>',
    rect: '<rect x="3" y="5" width="18" height="14" rx="3"/>',
    ellipse: '<ellipse cx="12" cy="12" rx="9" ry="7"/>',
    note: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v6"/><path d="M9 10h6"/>',
    select: '<path d="M4.04 4.69a.5.5 0 0 1 .65-.65l16 6.5a.5.5 0 0 1-.06.95l-6.13 1.58a2 2 0 0 0-1.43 1.43l-1.58 6.13a.5.5 0 0 1-.95.06z"/>',
    undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    send: '<path d="M22 2 11 13"/><path d="m22 2-7 20-4-9-9-4 20-7z"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    term: '<path d="m4 17 6-5-6-5"/><path d="M12 19h8"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    grip: '<circle cx="9" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.4" fill="currentColor" stroke="none"/>',
  };
  const svgIcon = (name, size = 18) => `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;
  const uid = () => Math.random().toString(36).slice(2, 10);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const api = { ready: false };
  window.__claudeAnnotate = api;

  const pageUrl = () => location.href;
  let shapes = []; // { id, type, color, ...geometry, ctx, batch }
  let notes = []; // { id, n, x, y, color, text, status, ctx, batch, result }
  let tool = "pen";
  let ink = INKS[0];
  let mode = "browse"; // draw | browse. Browse first: the page stays usable until a tool is picked
  let selected = null;
  let draft = null;
  const undo = [];
  const redo = [];
  let totals = { notes: 0, shapes: 0, pages: 0, unsent: 0, open: 0, batches: 0 };
  let linkState = "connecting"; // connecting | on | off
  let phase = "idle"; // idle | sending | sent | done
  let clearArmed = null;
  let sse = null;
  let quietTimer = null; // fires the "/annotate pull" hint when a Send gets no reaction
  let target = { id: null, name: "Claude", self: true }; // the session this page sends to

  // ---------------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------------
  // Remote mode: state stays here, per URL, until Send posts it to the gateway with this site's
  // token (see remoteSend).
  const REMOTE = !!CFG.remote;
  const ORIGIN = REMOTE ? String(CFG.remote.origin || "") : "";
  const local = { pages: new Map(), batches: new Set(), done: new Set() };
  // The counts of the page in view: Send in remote mode sends this page only.
  function localTotals() {
    let n = 0, s = 0, pages = 0, unsent = 0, open = 0;
    for (const [u, p] of local.pages) {
      if (u !== pageUrl()) continue;
      if (!p.notes.length && !p.shapes.length) continue;
      pages++; n += p.notes.length; s += p.shapes.length;
      unsent += p.notes.filter((x) => !x.batch).length + p.shapes.filter((x) => !x.batch).length;
      open += p.notes.filter((x) => x.batch && (x.status === "pending" || x.status === "working")).length;
    }
    return { notes: n, shapes: s, pages, unsent, open, batches: local.batches.size };
  }
  const unsentOn = (u) => { const p = local.pages.get(u); return p ? p.notes.filter((x) => !x.batch).length + p.shapes.filter((x) => !x.batch).length : 0; };
  async function localReq(method, p, body) {
    if (method === "GET" && p.startsWith("/state")) {
      const st = local.pages.get(new URLSearchParams(p.split("?")[1] || "").get("url")) || { shapes: [], notes: [] };
      return { ok: true, shapes: st.shapes, notes: st.notes, totals: localTotals() };
    }
    if (method === "PUT" && p === "/state") { local.pages.set(body.url, { shapes: body.shapes, notes: body.notes }); return { ok: true, totals: localTotals() }; }
    if (p === "/note/next") { let m = 0; for (const [, st] of local.pages) for (const k of st.notes) m = Math.max(m, k.n); return { ok: true, n: Math.max(m, ...notes.map((k) => k.n), 0) + 1 }; } // provisional: Send renumbers
    if (p === "/clear") { local.pages.clear(); return { ok: true }; }
    if (p.startsWith("/target")) return { ok: true, target: { id: null, name: "Claude", self: true } };
    throw new Error("not available on this page");
  }
  // Desktop: the binding takes a string; the server answers through CFG.deliver, a function only
  // this world has, matched by a call id the page never sees.
  const pending = Object.create(null);
  let callSeq = 0;
  if (BRIDGE && CFG.deliver) window[CFG.deliver] = (id, r) => { const f = pending[id]; if (f) { delete pending[id]; f(r); } };
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const id = `${++callSeq}`;
    pending[id] = (r) => (!r || r.code >= 400 ? reject(new Error((r && r.body && r.body.error) || `error ${r ? r.code : "?"}`)) : resolve(r));
    try { BRIDGE(JSON.stringify({ id, method, path: p, body })); } catch (e) { delete pending[id]; reject(e); }
  });
  const req = async (method, p, body) => {
    if (BRIDGE) return (await call(method, p, body)).body;
    if (REMOTE) return localReq(method, p, body);
    throw new Error("no link to the session");
  };
  let saveTimer = null;
  const save = () => {
    clearTimeout(saveTimer);
    const url = pageUrl(); // not when the timer fires: an SPA navigation may happen in between
    saveTimer = setTimeout(async () => {
      try {
        const r = await req("PUT", "/state", { url, shapes, notes });
        if (r.totals) { totals = r.totals; renderToolbar(); }
      } catch { setLink("off"); }
    }, 120);
  };

  // ---------------------------------------------------------------------------
  // DOM scaffold
  // ---------------------------------------------------------------------------
  let host, root, docLayer, svg, shapesG, draftG, pinsLayer, chrome, bar, popover, toasts, ticker, rim, menu;

  const CSS = `
:host { all: initial; position: absolute; top: 0; left: 0; width: 0; height: 0; z-index: 2147483646; display: block; }
*, *::before, *::after { box-sizing: border-box; }
.doc { position: absolute; top: 0; left: 0; overflow: visible; pointer-events: none; }
svg.ink { position: absolute; top: 0; left: 0; display: block; overflow: visible; pointer-events: none; touch-action: none; }
:host(.draw) svg.ink { pointer-events: auto; cursor: var(--cursor, crosshair); }
:host(.draw.t-select) svg.ink { cursor: default; }
svg.ink .hit { stroke: transparent; fill: none; stroke-width: 16; pointer-events: none; }
:host(.draw.t-select) svg.ink .hit { pointer-events: stroke; cursor: grab; }
:host(.draw.t-select) svg.ink rect.hit, :host(.draw.t-select) svg.ink ellipse.hit { pointer-events: all; }
:host(.dragging) svg.ink .hit, :host(.dragging) .pin .dot { cursor: grabbing !important; }
:host(.draw.t-select) svg.ink g.shape:hover .halo { stroke: rgba(255,255,255,.55); }
svg.ink g.shape.selected .halo { stroke: #fff; stroke-dasharray: 6 5; stroke-width: 7; }
svg.ink .halo { fill: none; stroke: rgba(10,8,14,.42); stroke-width: 7; stroke-linecap: round; stroke-linejoin: round; }
svg.ink .line { fill: none; stroke-width: 3.5; stroke-linecap: round; stroke-linejoin: round; }
svg.ink .head { stroke: rgba(10,8,14,.42); stroke-width: 2; stroke-linejoin: round; }
svg.ink g.draft { opacity: .9; }
:host(.capturing) svg.ink .hit, :host(.capturing) .chrome, :host(.capturing) .pop, :host(.capturing) g.shape.selected .halo { display: none !important; }
:host(.capturing) .pin .tag { white-space: normal; width: max-content; max-width: 260px; border-radius: 12px; }
:host(.capturing) .pin .dot { animation: none; }

.pins { position: absolute; top: 0; left: 0; pointer-events: none; }
.pin { position: absolute; width: 0; height: 0; pointer-events: none; }
.pin .dot {
  pointer-events: auto; position: absolute; left: -15px; top: -15px; width: 30px; height: 30px; border-radius: 999px;
  display: grid; place-items: center; cursor: grab; border: 0; padding: 0; touch-action: none;
  background: var(--ink); color: var(--ink-dark);
  font: 700 13px/1 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; font-variant-numeric: tabular-nums;
  box-shadow: 0 0 0 2.5px rgba(20,17,26,.9), 0 8px 22px -8px rgba(0,0,0,.7);
  transition: transform .15s cubic-bezier(.2,.8,.2,1);
  animation: pop .3s cubic-bezier(.34,1.56,.64,1) both;
}
.pin .dot:hover { transform: scale(1.1); }
.pin .dot:active { transform: scale(.94); }
.pin .dot:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
.pin .ring { position: absolute; left: -19px; top: -19px; width: 38px; height: 38px; border-radius: 999px; border: 2px solid transparent; border-top-color: var(--ink); opacity: 0; pointer-events: none; }
.pin.working .ring { opacity: 1; animation: spin 1s linear infinite; }
.pin.working .dot { animation: pulse 1.4s ease-in-out infinite; }
.pin.done .dot { background: #4ADE80; color: #06240F; }
.pin.done .dot .n { display: none; }
.pin.done .dot .ic { display: block; }
.pin .dot .ic { display: none; }
.pin.skipped .dot { background: #6B6775; color: #F4F1F7; }
.pin.pending .dot { box-shadow: 0 0 0 2.5px rgba(20,17,26,.9), 0 0 0 5px var(--ink-soft), 0 8px 22px -8px rgba(0,0,0,.7); }
.pin .tag {
  position: absolute; left: 20px; top: -13px; max-width: 220px; padding: 5px 10px 6px; border-radius: 999px;
  background: rgba(20,17,26,.86); color: #F4F1F7; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.1), 0 0 0 1px rgba(255,255,255,.07), 0 10px 24px -12px rgba(0,0,0,.7);
  font: 500 12.5px/1.25 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; letter-spacing: .005em;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: auto; cursor: pointer;
  animation: slide .3s cubic-bezier(.2,.8,.2,1) both;
}
.pin.done .tag .txt { text-decoration: line-through; color: rgba(244,241,247,.55); }
.pin.skipped .tag .txt { color: rgba(244,241,247,.6); }
.pin .tag .res { display: block; color: #4ADE80; margin-top: 3px; font-size: 11.5px; }
.pin.skipped .tag .res { color: #C9C4D2; }
.pin .tag .res:empty { display: none; }
.pin:has(.res:not(:empty)) .tag { white-space: normal; width: max-content; max-width: 260px; border-radius: 12px; padding: 7px 11px 8px; top: -15px; }

.chrome { position: fixed; inset: 0; pointer-events: none; color: #F4F1F7; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 13px; }
.chrome > * { pointer-events: auto; }
.rim { pointer-events: none; position: fixed; inset: 0; box-shadow: inset 0 0 0 3px var(--ink); opacity: 0; }
.rim.flash { animation: rimflash .7s cubic-bezier(.2,.8,.2,1) both; }

.bar {
  position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%);
  display: flex; align-items: center; gap: 2px; padding: 6px; border-radius: 999px;
  background: rgba(20,17,26,.84); backdrop-filter: blur(18px) saturate(140%); -webkit-backdrop-filter: blur(18px) saturate(140%);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.10), 0 0 0 1px rgba(255,255,255,.07), 0 24px 60px -24px rgba(0,0,0,.7);
  animation: rise .35s cubic-bezier(.2,.8,.2,1) both; user-select: none; -webkit-user-select: none;
}
.bar { width: max-content; } /* left: 50% would otherwise give it half the viewport and squeeze the buttons */
.bar > * { flex-shrink: 0; }
.bar.dragging { transition: none; }
.bar .grip { color: rgba(244,241,247,.35); cursor: grab; padding: 0 2px 0 4px; display: grid; place-items: center; }
.bar .grip:active { cursor: grabbing; }
.sep { width: 1px; height: 22px; background: rgba(255,255,255,.08); margin: 0 4px; }
.tb {
  position: relative; width: 36px; height: 36px; border-radius: 999px; border: 0; padding: 0; display: grid; place-items: center;
  background: transparent; color: rgba(244,241,247,.72); cursor: pointer;
  transition: background .15s cubic-bezier(.2,.8,.2,1), color .15s, transform .15s, box-shadow .15s;
}
.tb:hover { background: rgba(255,255,255,.08); color: #F4F1F7; }
.tb:active { transform: scale(.94); }
.tb:focus-visible { outline: 2px solid var(--ink); outline-offset: 1px; }
.tb.on { background: color-mix(in srgb, var(--ink) 20%, transparent); color: var(--ink); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ink) 45%, transparent); }
.tb .kbd { position: absolute; left: 50%; bottom: calc(100% + 10px); transform: translate(-50%, 4px); opacity: 0; pointer-events: none;
  padding: 4px 8px; border-radius: 8px; background: rgba(20,17,26,.95); color: #F4F1F7; font-size: 11.5px; font-weight: 600; white-space: nowrap;
  box-shadow: 0 0 0 1px rgba(255,255,255,.08); transition: opacity .15s, transform .15s cubic-bezier(.2,.8,.2,1); }
.tb .kbd b { color: rgba(244,241,247,.5); font-weight: 600; margin-left: 6px; }
.tb:hover .kbd, .tb:focus-visible .kbd { opacity: 1; transform: translate(-50%, 0); transition-delay: .35s; }
.mode { position: relative; }
.mode .st { position: absolute; right: 6px; top: 6px; width: 7px; height: 7px; border-radius: 999px; background: #6B6775; box-shadow: 0 0 0 2px rgba(20,17,26,1); }
.mode.on .st, .mode .st { transition: background .3s; }
:host(.link-on) .mode .st { background: #4ADE80; }
:host(.link-connecting) .mode .st { background: #FFD23F; animation: pulse 1.2s ease-in-out infinite; }
:host(.link-off) .mode .st { background: #FF5C5C; }
:host(.browse) .mode { background: rgba(255,255,255,.12); color: #F4F1F7; }

.inks { display: flex; gap: 9px; padding: 0 8px; }
.inkb { width: 22px; height: 22px; border-radius: 999px; border: 0; padding: 0; cursor: pointer; background: var(--c);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.35), 0 0 0 2px transparent; transition: transform .15s cubic-bezier(.2,.8,.2,1), box-shadow .15s; }
.inkb:hover { transform: scale(1.12); }
.inkb:active { transform: scale(.94); }
.inkb.on { box-shadow: inset 0 1px 0 rgba(255,255,255,.35), 0 0 0 2px rgba(20,17,26,1), 0 0 0 3.5px var(--c); }
.inkb:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }

.send {
  height: 36px; padding: 0 14px; margin-left: 2px; border: 0; border-radius: 999px; display: flex; align-items: center; gap: 8px;
  background: var(--ink); color: var(--ink-dark); cursor: pointer; font: 600 13px/1 inherit; font-family: inherit; letter-spacing: .005em;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.35); transition: transform .15s cubic-bezier(.2,.8,.2,1), filter .15s, background .3s, color .3s;
}
.send:hover { filter: brightness(1.06); }
.send:active { transform: scale(.96); }
.send:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
.send:disabled { cursor: default; filter: saturate(.6); opacity: .85; }
.send:has(.cnt):not(.sending, .sent) { padding-right: 6px; } /* tight against the count bubble, which sending/sent hide */
.send .cnt { min-width: 24px; height: 24px; padding: 0 7px; border-radius: 999px; display: grid; place-items: center; background: rgba(20,17,26,.9); color: #F4F1F7; font-weight: 700; font-variant-numeric: tabular-nums; transition: transform .2s cubic-bezier(.34,1.56,.64,1); }
.send .cnt.bump { animation: bump .35s cubic-bezier(.34,1.56,.64,1); }
.send .cnt .ic { display: none; }
.send .live { width: 8px; height: 8px; border-radius: 999px; background: var(--ink-dark); display: none; }
.send.sending .live, .send.sent .live { display: block; animation: pulse 1.2s ease-in-out infinite; }
.send.sending .cnt, .send.sent .cnt { display: none; }
.send.done { background: #4ADE80; color: #06240F; }
.send.done .cnt { background: rgba(6,36,15,.85); }
.send.done .cnt .ic { display: block; }
.send.done .cnt .num { display: none; }
.tb[disabled] { opacity: .35; }
.danger { color: rgba(244,241,247,.55); }
.danger:hover { color: #FF8A8A; background: rgba(255,92,92,.14); }
.danger.armed { width: auto; padding: 0 12px; gap: 6px; display: flex; align-items: center; color: #FF8A8A; background: rgba(255,92,92,.16); box-shadow: inset 0 0 0 1px rgba(255,92,92,.4); font-weight: 600; }
.danger.glow { animation: glow 1.6s ease-in-out 3; color: #F4F1F7; } /* finite: an endless animation keeps the page repainting */

.ticker { position: fixed; left: 50%; bottom: 72px; transform: translateX(-50%); padding: 6px 12px; border-radius: 999px; white-space: nowrap;
  background: rgba(20,17,26,.78); color: rgba(244,241,247,.8); font-size: 12px; font-weight: 500; letter-spacing: .01em;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.08), 0 0 0 1px rgba(255,255,255,.06); opacity: 0; transition: opacity .3s; pointer-events: none; }
.ticker.show { opacity: 1; }
.ticker .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: #F4F1F7; }

.toasts { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); display: flex; flex-direction: column; gap: 8px; align-items: center; pointer-events: none; }
.toast { max-width: min(560px, 90vw); padding: 10px 14px 11px; border-radius: 14px; background: rgba(20,17,26,.9); color: #F4F1F7; font-size: 13px; line-height: 1.35; font-weight: 500;
  backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.1), 0 0 0 1px rgba(255,255,255,.08), 0 20px 50px -20px rgba(0,0,0,.7);
  animation: drop .35s cubic-bezier(.2,.8,.2,1) both; display: flex; gap: 10px; align-items: flex-start; }
.toast.out { animation: lift .25s cubic-bezier(.2,.8,.2,1) both; }
.toast .ic { flex: none; margin-top: 1px; color: var(--ink); }
.toast.ok .ic { color: #4ADE80; }

.pop { position: fixed; width: min(292px, calc(100vw - 24px)); padding: 10px 10px 8px; border-radius: 14px; background: rgba(20,17,26,.92); color: #F4F1F7;
  backdrop-filter: blur(18px) saturate(140%); -webkit-backdrop-filter: blur(18px) saturate(140%);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.1), 0 0 0 1px rgba(255,255,255,.08), 0 24px 60px -20px rgba(0,0,0,.75);
  transform-origin: var(--ox, 0) var(--oy, 0); animation: popin .22s cubic-bezier(.34,1.56,.64,1) both; }
.pop.hidden { display: none; }
.tgt { width: auto !important; max-width: 170px; padding: 0 10px !important; gap: 6px; display: flex; align-items: center; font: 600 12px/1 inherit; font-family: inherit; }
.tgt .tname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tgt.away { color: #FFD23F; }
.menu { position: fixed; min-width: 220px; max-width: min(340px, calc(100vw - 24px)); padding: 6px; border-radius: 14px; background: rgba(20,17,26,.95); color: #F4F1F7;
  box-shadow: 0 0 0 1px rgba(255,255,255,.08), 0 24px 60px -20px rgba(0,0,0,.75); }
.menu.hidden { display: none; }
.menu .mh { padding: 6px 8px 4px; font-size: 11px; color: rgba(244,241,247,.55); }
.menu button { display: grid; grid-template-columns: 16px 1fr; gap: 2px 8px; width: 100%; text-align: left; padding: 8px; border: 0; border-radius: 10px; background: transparent; color: inherit; cursor: pointer; font: 13px/1.25 inherit; font-family: inherit; }
.menu button:hover, .menu button.on { background: rgba(255,255,255,.08); }
.menu .ck { grid-row: span 2; align-self: center; }
.menu .nm { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.menu .cw { font-size: 11px; color: rgba(244,241,247,.55); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pop .head { display: flex; align-items: center; gap: 8px; margin: 0 0 8px; }
.pop .num { width: 22px; height: 22px; border-radius: 999px; display: grid; place-items: center; background: var(--ink); color: var(--ink-dark); font-weight: 700; font-size: 12px; }
.pop .title { font-weight: 600; font-size: 12.5px; color: rgba(244,241,247,.72); flex: 1; }
.pop .del { width: 26px; height: 26px; }
.pop textarea { width: 100%; min-height: 60px; max-height: 180px; resize: none; border: 0; outline: 0; border-radius: 9px; padding: 9px 10px; margin: 0;
  background: rgba(255,255,255,.06); color: #F4F1F7; font: 500 13.5px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: inset 0 0 0 1px rgba(255,255,255,.08); transition: box-shadow .15s; }
.pop textarea:focus { box-shadow: inset 0 0 0 1.5px var(--ink); }
.pop textarea::placeholder { color: rgba(244,241,247,.4); }
.pop .hint { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 8px; padding: 0 2px; font-size: 10.5px; color: rgba(244,241,247,.45); font-weight: 500; white-space: nowrap; }
.pop .hint kbd { font: inherit; color: rgba(244,241,247,.7); }
.pop .ok { height: 28px; padding: 0 12px; border: 0; border-radius: 999px; background: var(--ink); color: var(--ink-dark); font: 600 12px/1 inherit; font-family: inherit; cursor: pointer; display: flex; align-items: center; gap: 6px; transition: transform .15s, filter .15s; }
.pop .ok:hover { filter: brightness(1.06); }
.pop .ok:active { transform: scale(.96); }

.pin .badge { position: absolute; left: 9px; top: -19px; width: 10px; height: 10px; border-radius: 999px; background: #FF4D8D; box-shadow: 0 0 0 2px rgba(20,17,26,.9); display: none; pointer-events: none; }
.pin.unread .badge { display: block; }
.pop .msgs { display: flex; flex-direction: column; gap: 6px; max-height: 240px; overflow: auto; margin: 0 0 8px; }
.pop .msg { padding: 7px 9px; border-radius: 10px; font-size: 12.5px; line-height: 1.35; white-space: pre-wrap; word-break: break-word; max-width: 88%; }
.pop .msg.you { align-self: flex-end; background: rgba(255,255,255,.1); }
.pop .msg.claude { align-self: flex-start; background: rgba(53,215,255,.14); }
.pop .msg .who { display: block; font-size: 10.5px; color: rgba(244,241,247,.5); margin-bottom: 2px; font-weight: 600; }
.pop .row { display: flex; gap: 8px; justify-content: space-between; align-items: center; margin-top: 8px; }
.pop .approve { height: 28px; padding: 0 12px; border: 0; border-radius: 999px; background: #4ADE80; color: #06240F; font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 6px; }
.pop .x { width: 26px; height: 26px; }
.chip, .sel .cmt { position: absolute; height: 28px; border: 0; border-radius: 999px; display: flex; align-items: center; gap: 6px; cursor: pointer; pointer-events: auto; font-family: inherit; font-size: 12px; font-weight: 600;
  background: rgba(20,17,26,.92); color: #F4F1F7; box-shadow: inset 0 1px 0 rgba(255,255,255,.1), 0 0 0 1px rgba(255,255,255,.08), 0 10px 24px -12px rgba(0,0,0,.7); animation: pop .2s cubic-bezier(.34,1.56,.64,1) both; }
.chip { padding: 0 11px; margin-top: -40px; }
.sel .cmt { right: 20px; top: -44px; width: 28px; padding: 0; justify-content: center; }
.sel { position: absolute; pointer-events: none; }
.sel .del { position: absolute; right: -14px; top: -44px; width: 28px; height: 28px; border-radius: 999px; border: 0; padding: 0; display: grid; place-items: center; cursor: pointer; pointer-events: auto;
  background: rgba(20,17,26,.92); color: #FF8A8A; box-shadow: inset 0 1px 0 rgba(255,255,255,.1), 0 0 0 1px rgba(255,255,255,.08), 0 10px 24px -12px rgba(0,0,0,.7); animation: pop .2s cubic-bezier(.34,1.56,.64,1) both; }
.sel .del:hover { background: rgba(255,92,92,.2); }
.sel .hdl { position: absolute; width: 12px; height: 12px; margin: -6px 0 0 -6px; border-radius: 999px; background: #fff; box-shadow: 0 0 0 2px rgba(10,8,14,.6), 0 2px 6px rgba(0,0,0,.4); pointer-events: auto; cursor: move; }
.sel .hdl.nw, .sel .hdl.se { cursor: nwse-resize; }
.sel .hdl.ne, .sel .hdl.sw { cursor: nesw-resize; }

@keyframes pop { from { transform: scale(.4); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes slide { from { transform: translateX(-6px); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes rise { from { transform: translate(-50%, 12px); opacity: 0; } to { transform: translate(-50%, 0); opacity: 1; } }
@keyframes drop { from { transform: translateY(-10px); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes lift { to { transform: translateY(-8px); opacity: 0; } }
@keyframes popin { from { transform: scale(.85); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
@keyframes bump { 0% { transform: scale(1); } 40% { transform: scale(1.35); } 100% { transform: scale(1); } }
@keyframes rimflash { 0% { opacity: 0; } 20% { opacity: .9; } 100% { opacity: 0; } }
@keyframes glow { 0%, 100% { box-shadow: 0 0 0 0 rgba(255,138,138,0); } 50% { box-shadow: 0 0 0 4px rgba(255,138,138,.35); } }
@keyframes wiggle { 0% { transform: none; } 30% { transform: translateY(-6px) scale(1.12); } 60% { transform: translateY(0) scale(.96); } 100% { transform: none; } }
.pin .dot.wiggle { animation: wiggle .5s cubic-bezier(.34,1.56,.64,1) both; }
@keyframes riseN { from { transform: translateY(12px); opacity: 0; } to { transform: none; opacity: 1; } }
/* Narrow windows: the bar wraps into rows, centred and inside the viewport. Keep 720 in sync with NARROW. */
@media (max-width: 720px) {
  .bar { left: 8px; right: 8px; bottom: 8px; width: fit-content; max-width: calc(100vw - 16px); margin: 0 auto; transform: none; animation-name: riseN;
    flex-wrap: wrap; justify-content: center; row-gap: 4px; border-radius: 24px; }
  .bar .grip, .bar .sep { display: none; }
  .ticker { bottom: 108px; max-width: calc(100vw - 24px); overflow: hidden; text-overflow: ellipsis; }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
`;

  function mount() {
    if (host) return;
    host = document.createElement("claude-annotate");
    host.setAttribute("data-claude-annotate", "");
    root = host.attachShadow({ mode: "closed" }); // closed: page scripts can't read notes or press our buttons
    if (CFG.debug) api.root = root; // annotate_debug only, and only in this world
    // A constructed stylesheet is not inline CSS, so a strict style-src on the page doesn't block it.
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement("style");
      style.textContent = CSS;
      root.appendChild(style);
    }

    docLayer = el("div", "doc");
    svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "ink");
    svg.innerHTML = th('<g class="shapes"></g><g class="draftg"></g>');
    shapesG = svg.firstElementChild;
    draftG = svg.lastElementChild;
    docLayer.appendChild(svg);
    pinsLayer = el("div", "pins");
    docLayer.appendChild(pinsLayer);
    root.appendChild(docLayer);

    chrome = el("div", "chrome");
    rim = el("div", "rim");
    chrome.appendChild(rim);
    toasts = el("div", "toasts");
    toasts.setAttribute("aria-live", "polite");
    chrome.appendChild(toasts);
    ticker = el("div", "ticker");
    ticker.setAttribute("aria-live", "polite");
    chrome.appendChild(ticker);
    popover = el("div", "pop hidden");
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", "Note");
    chrome.appendChild(popover);
    menu = el("div", "menu hidden");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Send to session");
    chrome.appendChild(menu);
    bar = el("div", "bar");
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Annotate");
    chrome.appendChild(bar);
    root.appendChild(chrome);

    document.documentElement.appendChild(host);
    if (RENDER_ONLY) host.classList.add("capturing");
    applyInk();
    setMode(mode);
    renderToolbar();
    sizeDoc();
    bindEvents();
    restoreBarPos();
    hydrate().finally(() => { api.ready = true; }); // the server screenshots temp pages once ready
    if (REMOTE) setLink("on"); else connectSse();
  }

  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = th(html);
    return e;
  }



  // ---------------------------------------------------------------------------
  // Sizing / coordinates
  // ---------------------------------------------------------------------------
  function docSize() {
    // Body, not <html>: our own layer is a child of <html> and would hold the old size forever.
    const d = document.documentElement, b = document.body;
    return { w: Math.max(b ? b.scrollWidth : 0, d.clientWidth), h: Math.max(b ? b.scrollHeight : 0, d.clientHeight) };
  }
  let lastSize = { w: 0, h: 0 };
  function sizeDoc() {
    const s = docSize();
    if (s.w === lastSize.w && s.h === lastSize.h) return;
    lastSize = s;
    docLayer.style.width = s.w + "px";
    docLayer.style.height = s.h + "px";
    svg.setAttribute("width", s.w);
    svg.setAttribute("height", s.h);
    svg.setAttribute("viewBox", `0 0 ${s.w} ${s.h}`);
  }
  const toDoc = (e) => [Math.round(e.clientX + scrollX), Math.round(e.clientY + scrollY)];

  // ---------------------------------------------------------------------------
  // Element context (what is under a point)
  // ---------------------------------------------------------------------------
  function elementAt(x, y) {
    host.style.visibility = "hidden"; // takes the host out of hit testing
    const e = document.elementFromPoint(clamp(x - scrollX, 0, innerWidth - 1), clamp(y - scrollY, 0, innerHeight - 1));
    host.style.visibility = "";
    return !e || e === document.documentElement ? null : e;
  }
  function shortSel(e) {
    if (!e || e.nodeType !== 1) return "";
    let s = e.tagName.toLowerCase();
    if (e.id) return `${s}#${e.id}`;
    const cls = [...e.classList].filter((c) => !/^(css-|sc-|_)/.test(c) && c.length < 40).slice(0, 2);
    if (cls.length) s += "." + cls.join(".");
    const role = e.getAttribute("role");
    if (role) s += `[role=${role}]`;
    const dt = e.getAttribute("data-testid");
    if (dt) s += `[data-testid=${dt}]`;
    return s;
  }
  // React keeps its fibers in properties of the DOM nodes, which only the page's own world can see.
  // A small probe in the page's world (server/index.mjs, REACT_PROBE) answers a DOM event with the
  // result in an attribute. What it says is page data, like the rest of the element context.
  function reactInfo(e) {
    if (CFG.react && e) {
      try {
        e.dispatchEvent(new CustomEvent(CFG.react.evt));
        const v = e.getAttribute(CFG.react.attr);
        e.removeAttribute(CFG.react.attr);
        if (v) { const j = JSON.parse(v); return { components: Array.isArray(j.components) ? j.components.slice(0, 5).map(String) : [], source: j.source ? String(j.source) : null }; }
      } catch { /* not react */ }
      return { components: [], source: null };
    }
    return reactInfoHere(e);
  }
  // <react-probe> (also run in the page's own world by server/index.mjs)
  function reactInfoHere(e) {
    const out = { components: [], source: null };
    try {
      let node = e, fiber = null;
      for (let i = 0; i < 6 && node && !fiber; i++) {
        const k = Object.keys(node).find((key) => key.startsWith("__reactFiber$"));
        if (k) fiber = node[k];
        else node = node.parentElement;
      }
      if (!fiber) return out;
      const isLibFile = (file) => /node_modules|\/@(?!fs\/)|react-dom|react-refresh|chunk-|\.vite\//.test(file);
      // ponytail: React 19 line numbers are post-transform (esbuild-shifted under Vite, chunk
      // offsets under Turbopack). The file is right, the line is a hint. React 18 is exact.
      // Where this fiber was created: React <19 keeps _debugSource, React 19 keeps the
      // owner stack. Returns { src, user } with src like "src/App.tsx:12".
      const callSite = (f) => {
        if (f._debugSource && f._debugSource.fileName) {
          const file = f._debugSource.fileName;
          return { src: `${relPath(file)}:${f._debugSource.lineNumber}`, user: !isLibFile(file) };
        }
        const st = f._debugStack;
        const stack = typeof st === "string" ? st : st && st.stack;
        if (!stack) return null;
        const frames = [...stack.matchAll(/\(?((?:https?:\/\/[^\s)]+?)|(?:\/[^\s)]+?)):(\d+):(\d+)\)?/g)].map((x) => ({ file: x[1], line: x[2] }));
        const user = frames.find((fr) => !isLibFile(fr.file));
        if (user) return { src: `${relPath(user.file)}:${user.line}`, user: true };
        return frames.length ? { src: null, user: false } : null;
      };
      const nameOf = (t) => (typeof t === "function" ? (t.displayName || t.name) : t && typeof t === "object" ? (t.displayName || (t.render && (t.render.displayName || t.render.name)) || (t.type && (t.type.displayName || t.type.name))) : null) || null;
      const NOISE = /Slot|Collection|Provider|Consumer|Context|Impl$|^Primitive|Presence|Portal|FocusScope|Dismissable|RovingFocus|^Fragment$|^Suspense$|^StrictMode$|^Profiler$|^Root$/;
      let f = fiber;
      for (let depth = 0; f && depth < 80; depth++, f = f.return) {
        const name = nameOf(f.type);
        const site = callSite(f);
        if (!out.source && site && site.user) out.source = site.src;
        if (name && !name.startsWith("_") && !NOISE.test(name) && out.components.length < 5 && !out.components.includes(name)) {
          // Keep components that appear in the user's own JSX (or whose origin is unknown).
          if (!site || site.user) out.components.push(name);
        }
        if (out.components.length >= 5 && out.source) break;
      }
    } catch { /* not react */ }
    return out;
  }
  function relPath(p) {
    if (!/^https?:/.test(p)) return p.replace(/^\/\.\//, ""); // FS path (React 18) or webpack-internal "/./app/page.tsx"
    try { p = new URL(p).pathname; } catch { return p; } // Vite: drop origin and ?t=
    return p.startsWith("/@fs/") ? p.slice(4) : p.replace(/^\//, ""); // /@fs/abs → /abs, /src/x.tsx → src/x.tsx
  }
  // </react-probe>


  function describe(e) {
    if (!e || e === document.body || e === document.documentElement) return null;
    const r = e.getBoundingClientRect();
    const text = (e.innerText || e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 90);
    const chain = [];
    let p = e.parentElement;
    while (p && p !== document.body && chain.length < 3) { chain.unshift(shortSel(p)); p = p.parentElement; }
    return {
      selector: shortSel(e), text,
      rect: [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)],
      chain: chain.join(" > "), react: reactInfo(e),
    };
  }
  function ctxAtPoint(x, y) { return describe(elementAt(x, y)); }
  function ctxForBox(x, y, w, h) {
    const c = ctxAtPoint(x + w / 2, y + h / 2);
    const inside = [];
    try {
      const hasOwnText = (n) => [...n.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim());
      const cands = [];
      for (const n of document.body.querySelectorAll("*")) {
        if (n.closest("svg")) continue;
        const interactive = /^(BUTTON|A|INPUT|SELECT|TEXTAREA|IMG|LABEL)$/.test(n.tagName) || n.getAttribute("role") === "button";
        if (!interactive && !hasOwnText(n)) continue;
        const r = n.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const nx = r.left + scrollX, ny = r.top + scrollY;
        if (nx >= x - 4 && ny >= y - 4 && nx + r.width <= x + w + 4 && ny + r.height <= y + h + 4) {
          const t = (n.textContent || n.getAttribute("alt") || n.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 40);
          const fs = parseFloat(getComputedStyle(n).fontSize) || 0;
          cands.push({ n, t, fs, area: r.width * r.height });
        }
      }
      cands.sort((a, b) => b.fs - a.fs || b.area - a.area);
      const seen = new Set();
      for (const c of cands) {
        const key = `${shortSel(c.n)}|${c.t}`;
        if (seen.has(key)) continue;
        seen.add(key);
        inside.push(`<${shortSel(c.n)}>${c.t ? ` "${c.t}"` : ""}`);
        if (inside.length >= 6) break;
      }
    } catch { /* ignore */ }
    if (c) c.inside = inside;
    return c;
  }
  function ctxForShape(s) {
    const b = bbox(s);
    if (s.type === "arrow") return ctxAtPoint(s.x2, s.y2);
    if (s.type === "rect" || s.type === "ellipse") return ctxForBox(b.x, b.y, b.w, b.h);
    return ctxForBox(b.x, b.y, b.w, b.h); // pen: usually a circle around something
  }

  // ---------------------------------------------------------------------------
  // Geometry + rendering of marks
  // ---------------------------------------------------------------------------
  function bbox(s) {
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
  function penPath(pts) {
    if (pts.length < 2) return `M${pts[0][0]} ${pts[0][1]}`;
    let d = `M${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
      d += ` Q${pts[i][0]} ${pts[i][1]} ${mx} ${my}`;
    }
    const l = pts[pts.length - 1];
    d += ` L${l[0]} ${l[1]}`;
    return d;
  }
  function arrowParts(s) {
    const a = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
    const size = 15;
    const bx = s.x2 - Math.cos(a) * size * 0.75, by = s.y2 - Math.sin(a) * size * 0.75;
    const p1 = [s.x2 - size * Math.cos(a - 0.5), s.y2 - size * Math.sin(a - 0.5)];
    const p2 = [s.x2 - size * Math.cos(a + 0.5), s.y2 - size * Math.sin(a + 0.5)];
    return { line: `M${s.x1} ${s.y1} L${bx} ${by}`, head: `${s.x2},${s.y2} ${p1[0]},${p1[1]} ${p2[0]},${p2[1]}` };
  }
  function shapeSvg(s, cls = "shape") {
    const hex = (INKS.find((i) => i.id === s.color) || INKS[0]).hex;
    let body = "", hit = "";
    if (s.type === "pen") {
      const d = penPath(s.points);
      body = `<path class="halo" d="${d}"/><path class="line" stroke="${hex}" d="${d}"/>`;
      hit = `<path class="hit" d="${d}"/>`;
    } else if (s.type === "rect") {
      const a = `x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="8"`;
      body = `<rect class="halo" ${a}/><rect class="line" stroke="${hex}" ${a}/>`;
      hit = `<rect class="hit" ${a}/>`;
    } else if (s.type === "ellipse") {
      const a = `cx="${s.x + s.w / 2}" cy="${s.y + s.h / 2}" rx="${s.w / 2}" ry="${s.h / 2}"`;
      body = `<ellipse class="halo" ${a}/><ellipse class="line" stroke="${hex}" ${a}/>`;
      hit = `<ellipse class="hit" ${a}/>`;
    } else if (s.type === "arrow") {
      const { line, head } = arrowParts(s);
      body = `<path class="halo" d="${line}"/><path class="line" stroke="${hex}" d="${line}"/><polygon class="head" fill="${hex}" points="${head}"/>`;
      hit = `<path class="hit" d="M${s.x1} ${s.y1} L${s.x2} ${s.y2}"/>`;
    } else if (s.type === "line") {
      const d = `M${s.x1} ${s.y1} L${s.x2} ${s.y2}`;
      body = `<path class="halo" d="${d}"/><path class="line" stroke="${hex}" d="${d}"/>`;
      hit = `<path class="hit" d="${d}"/>`;
    }
    return `<g class="${cls}${selected === s.id ? " selected" : ""}" data-id="${s.id}">${body}${hit}</g>`;
  }
  function renderInk() {
    shapesG.innerHTML = th(shapes.map((s) => shapeSvg(s)).join(""));
    renderDraft();
    renderSelection();
  }
  function renderDraft() { draftG.innerHTML = th(draft ? shapeSvg(draft, "draft") : ""); }
  function renderShape(s) { // one committed shape, while it is being moved
    const g = shapesG.querySelector(`g.shape[data-id="${s.id}"]`);
    if (g) g.outerHTML = shapeSvg(s); else renderInk();
    renderSelection();
  }
  let selBox = null;
  function renderSelection() {
    if (selBox) { selBox.remove(); selBox = null; }
    const s = shapes.find((x) => x.id === selected);
    if (!s || mode !== "draw") return;
    const b = bbox(s);
    selBox = el("div", "sel");
    selBox.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
    const del = el("button", "del", svgIcon("x", 15));
    del.title = "Delete (⌫)";
    del.addEventListener("click", (e) => { e.stopPropagation(); deleteSelected(); });
    selBox.appendChild(del);
    if (!notes.some((n) => n.shape === s.id)) {
      const cmt = el("button", "cmt", svgIcon("note", 15));
      cmt.title = "Comment on this mark";
      cmt.addEventListener("click", (e) => { e.stopPropagation(); commentOn(s); });
      selBox.appendChild(cmt);
    }
    for (const [k, hx, hy] of handlesOf(s)) {
      const h = el("span", `hdl ${k}`);
      h.style.left = hx - b.x + "px"; h.style.top = hy - b.y + "px";
      h.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation(); e.preventDefault();
        const [x, y] = toDoc(e);
        drag = { kind: "shape", handle: k, s, orig: JSON.parse(JSON.stringify(s)), x, y, before: snapshot(), moved: false };
        svg.setPointerCapture(e.pointerId); // onMove/onUp on the svg take it from here
      });
      selBox.appendChild(h);
    }
    pinsLayer.appendChild(selBox);
  }

  // ---------------------------------------------------------------------------
  // Pins
  // ---------------------------------------------------------------------------
  function renderPins() {
    const keep = selBox;
    pinsLayer.innerHTML = th("");
    for (const n of notes) {
      const inkDef = INKS.find((i) => i.id === n.color) || INKS[0];
      const p = el("div", `pin ${n.status || "draft"}`);
      p.dataset.id = n.id;
      p.style.cssText = `left:${n.x}px;top:${n.y}px;--ink:${inkDef.hex};--ink-dark:${inkDef.dark};--ink-soft:${inkDef.hex}55`;
      p.innerHTML = th(`<span class="ring"></span><button class="dot" type="button" aria-label="Note ${esc(n.n)}"><span class="n">${esc(n.n)}</span>${svgIcon("check", 15)}</button><span class="tag" title="${esc(n.text)}">${tagHtml(n)}</span><span class="badge"></span>`);
      if (n.unread) p.classList.add("unread");
      pinsLayer.appendChild(p);
    }
    if (keep) pinsLayer.appendChild(keep);
    if (chip) pinsLayer.appendChild(chip);
  }
  function tagHtml(n) { return `<span class="txt">${esc(n.text || "…")}</span>${n.result ? `<span class="res">${esc(n.result)}</span>` : ""}`; }
  function updatePin(n) {
    const p = pinsLayer.querySelector(`.pin[data-id="${n.id}"]`);
    if (!p) return renderPins();
    p.className = `pin ${n.status || "draft"}${n.unread ? " unread" : ""}`;
    p.querySelector(".tag").innerHTML = th(tagHtml(n));
  }
  function wigglePins(stagger = 50) {
    [...pinsLayer.querySelectorAll(".pin .dot")].forEach((d, i) => {
      setTimeout(() => { d.classList.remove("wiggle"); void d.offsetWidth; d.classList.add("wiggle"); }, i * stagger);
    });
  }

  // ---------------------------------------------------------------------------
  // Popover (note text)
  // ---------------------------------------------------------------------------
  let popNote = null, popKind = "edit";
  // The dev server may full-reload the page mid-sentence; keep the open note's text so mount can reopen it.
  const DRAFT_KEY = "claude-annotate:draft";
  const stashDraft = (v) => { try { v ? sessionStorage.setItem(DRAFT_KEY, JSON.stringify(v)) : sessionStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ } };
  function reopenDraft() {
    let d; try { d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || "null"); } catch { return; }
    if (!d || d.url !== pageUrl() || popNote) return;
    let note = notes.find((k) => k.id === d.note.id);
    if (!note) { if (!d.isNew) return stashDraft(null); note = d.note; notes.push(note); renderPins(); }
    openPopover(note, d.isNew, d.text);
  }
  function openPopover(note, isNew = false, text = note.text) {
    popNote = note;
    const inkDef = INKS.find((i) => i.id === note.color) || INKS[0];
    popover.style.setProperty("--ink", inkDef.hex);
    popover.style.setProperty("--ink-dark", inkDef.dark);
    popover.innerHTML = th(`
      <div class="head"><span class="num">${note.n}</span><span class="title">${isNew ? "What should change here?" : "Note " + note.n}</span>
        <button class="tb del" type="button" title="Delete note">${svgIcon("trash", 15)}</button></div>
      <textarea placeholder="e.g. make this less loud, same style as the card on the left" rows="2" maxlength="600"></textarea>
      <div class="hint"><span><kbd>↵</kbd> save · <kbd>⇧↵</kbd> line · <kbd>esc</kbd> ${isNew ? "discard" : "close"}</span><button class="ok" type="button">${svgIcon("check", 13)} Save</button></div>`);
    const ta = popover.querySelector("textarea");
    ta.value = text || "";
    popover.classList.remove("hidden");
    const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(180, ta.scrollHeight) + "px"; };
    ta.addEventListener("input", grow);
    const url = pageUrl();
    ta.addEventListener("input", () => stashDraft({ url, note, isNew, text: ta.value }));
    grow();
    placePopover();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commitPopover(); }
      if (e.key === "Escape") { e.preventDefault(); cancelPopover(isNew); }
    });
    popover.querySelector(".ok").addEventListener("click", commitPopover);
    popover.querySelector(".del").addEventListener("click", () => { deleteNote(note.id); closePopover(); });
  }
  function placePopover() {
    if (!popNote || popover.classList.contains("hidden")) return;
    const px = popNote.x - scrollX, py = popNote.y - scrollY;
    const w = popover.offsetWidth || 292, h = popover.offsetHeight || 150;
    let left = px + 24, top = py - 14;
    let ox = "0", oy = "0";
    if (left + w > innerWidth - 12) { left = px - 24 - w; ox = "100%"; }
    if (top + h > innerHeight - 12) { top = Math.max(12, py - h + 14); oy = "100%"; }
    popover.style.left = clamp(left, 12, innerWidth - w - 12) + "px";
    popover.style.top = clamp(top, 12, innerHeight - h - 12) + "px";
    popover.style.setProperty("--ox", ox);
    popover.style.setProperty("--oy", oy);
  }
  function commitPopover() {
    if (!popNote) return;
    if (popKind === "thread") { closePopover(); return; } // a half-written reply is not the note's text
    const ta = popover.querySelector("textarea");
    const t = (ta.value || "").trim();
    if (!t) { deleteNote(popNote.id); closePopover(); return; }
    pushUndo();
    popNote.text = t;
    closePopover();
    renderPins();
    save();
  }
  function cancelPopover(isNew) {
    if (isNew && popNote && !popNote.text) deleteNote(popNote.id, true);
    closePopover();
  }
  function closePopover() {
    const was = popNote;
    popKind = "edit";
    popover.classList.add("hidden");
    popover.innerHTML = th("");
    popNote = null;
    stashDraft(null);
    if (was) { const d = pinsLayer.querySelector(`.pin[data-id="${was.id}"] .dot`); if (d) d.focus({ preventScroll: true }); }
  }

  // ---------------------------------------------------------------------------
  // Threads: a sent note's balloon, where Claude and the person talk until it's approved
  // ---------------------------------------------------------------------------
  const threadPost = (note, body) => (REMOTE ? site("POST", "thread", { batch: note.batch, n: note.n, ...body }) : req("POST", "/thread", { batch: note.batch, n: note.n, ...body }));
  const STATUS_WORD = { pending: "waiting for Claude", working: "Claude is on it", done: "done", skipped: "skipped" };
  // focus: only when the person opened it (a tap on the pin). A reply from Claude or a refresh never
  // takes the keyboard: what they were typing in the page must not end up in the thread.
  function openThread(note, focus = false) {
    const prevTa = popNote === note && popKind === "thread" ? popover.querySelector("textarea") : null;
    const kept = prevTa ? prevTa.value : "", hadFocus = !!prevTa && root.activeElement === prevTa;
    popNote = note; popKind = "thread";
    if (note.unread) { note.unread = false; updatePin(note); }
    const inkDef = INKS.find((i) => i.id === note.color) || INKS[0];
    popover.style.setProperty("--ink", inkDef.hex);
    popover.style.setProperty("--ink-dark", inkDef.dark);
    const msgs = [{ from: "user", text: note.text }, ...(note.thread || [])];
    popover.innerHTML = th(`
      <div class="head"><span class="num">${esc(note.n)}</span><span class="title">Note ${esc(note.n)} · ${esc(STATUS_WORD[note.status] || "sent")}</span>
        <button class="tb x" type="button" title="Close (esc)">${svgIcon("x", 15)}</button></div>
      <div class="msgs">${msgs.map((m) => `<div class="msg ${m.from === "claude" ? "claude" : "you"}"><span class="who">${m.from === "claude" ? "Claude" : "You"}</span>${esc(m.text || "")}</div>`).join("")}</div>
      <textarea placeholder="Reply to Claude…" rows="1" maxlength="2000"></textarea>
      <div class="row"><button class="approve" type="button" title="It's right: close this note and its mark">${svgIcon("check", 13)} Approve</button><button class="ok" type="button">${svgIcon("send", 13)} Reply</button></div>`);
    popover.classList.remove("hidden");
    const box = popover.querySelector(".msgs"); box.scrollTop = box.scrollHeight;
    const ta = popover.querySelector("textarea");
    const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(140, ta.scrollHeight) + "px"; };
    ta.addEventListener("input", grow);
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendReply(note, ta); }
      if (e.key === "Escape") { e.preventDefault(); closePopover(); }
    });
    popover.querySelector(".ok").addEventListener("click", () => sendReply(note, ta));
    popover.querySelector(".approve").addEventListener("click", () => approveNote(note));
    popover.querySelector(".x").addEventListener("click", () => closePopover());
    placePopover();
    if (kept && !ta.disabled) { ta.value = kept; grow(); }
    if (hadFocus || (focus && !matchMedia("(pointer:coarse)").matches)) ta.focus({ preventScroll: true }); // on phones the keyboard waits for a tap
  }
  async function sendReply(note, ta) {
    const t = (ta.value || "").trim();
    if (!t || ta.disabled) return;
    ta.disabled = true;
    try { await threadPost(note, { text: t }); }
    catch (e) { ta.disabled = false; toast(`Not sent: ${e.message}.`); return; }
    (note.thread ||= []).push({ from: "user", text: t });
    note.status = "pending"; note.result = "";
    updatePin(note);
    if (REMOTE) { local.done.delete(note.batch); pollLoop(); }
    totals = REMOTE ? localTotals() : { ...totals, open: (totals.open || 0) + 1 };
    phase = "sent"; renderToolbar();
    if (popNote === note) { const ta2 = popover.querySelector("textarea"); if (ta2) ta2.value = ""; openThread(note, true); }
  }
  async function approveNote(note) {
    try { await threadPost(note, { action: "approve" }); }
    catch (e) { toast(`Couldn't approve: ${e.message}.`); return; }
    notes = notes.filter((k) => k.id !== note.id);
    if (note.shape) shapes = shapes.filter((k) => k.id !== note.shape);
    approvedIds.add(note.id); if (note.shape) approvedIds.add(note.shape); // approved is final: undo doesn't bring it back
    closePopover(); renderInk(); renderPins(); save(); renderToolbar();
    toast(`Note ${note.n} approved.`, "ok");
  }
  // A comment on a mark: a note pinned at the mark's corner, linked to it.
  let chip = null, chipTimer = null;
  function hideChip() { clearTimeout(chipTimer); if (chip) { chip.remove(); chip = null; } }
  function showChip(s) {
    hideChip();
    const b = bbox(s);
    chip = el("button", "chip", `${svgIcon("note", 14)}Comment`);
    chip.type = "button";
    chip.style.left = Math.round(b.x + b.w) + "px"; chip.style.top = Math.round(b.y) + "px";
    chip.addEventListener("pointerdown", (e) => e.stopPropagation());
    chip.addEventListener("click", (e) => { e.stopPropagation(); const k = s; hideChip(); commentOn(k); });
    pinsLayer.appendChild(chip);
    chipTimer = setTimeout(hideChip, 5000);
  }
  function commentOn(s) {
    const b = bbox(s);
    createNote(Math.round(b.x + b.w), Math.round(b.y), s);
  }

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------
  const approvedIds = new Set();
  function snapshot() { return JSON.stringify({ shapes, notes }); }
  function pushUndo() { undo.push(snapshot()); if (undo.length > 60) undo.shift(); redo.length = 0; renderToolbar(); }
  // Undo and redo move marks, never their sent state: what went out stays out (no resend).
  function restore(json) {
    const s = JSON.parse(json);
    const sentN = new Map(notes.filter((n) => n.batch).map((n) => [n.id, n]));
    const sentS = new Map(shapes.filter((k) => k.batch).map((k) => [k.id, k]));
    for (const n of s.notes) { const c = sentN.get(n.id); if (c) { n.batch = c.batch; n.status = c.status; n.result = c.result; } }
    for (const k of s.shapes) { const c = sentS.get(k.id); if (c) k.batch = c.batch; }
    shapes = s.shapes.filter((k) => !approvedIds.has(k.id)); notes = s.notes.filter((n) => !approvedIds.has(n.id)); selected = null; renderInk(); renderPins(); save(); renderToolbar();
  }
  function doUndo() { if (!undo.length) return; redo.push(snapshot()); restore(undo.pop()); }
  function doRedo() { if (!redo.length) return; undo.push(snapshot()); restore(redo.pop()); }
  function addShape(s) { pushUndo(); s.ctx = ctxForShape(s); shapes.push(s); renderInk(); save(); showChip(s); }
  function translateShape(s, o, dx, dy) {
    if (s.type === "pen") s.points = o.points.map(([x, y]) => [x + dx, y + dy]);
    else if (s.type === "arrow" || s.type === "line") { s.x1 = o.x1 + dx; s.y1 = o.y1 + dy; s.x2 = o.x2 + dx; s.y2 = o.y2 + dy; }
    else { s.x = o.x + dx; s.y = o.y + dy; }
  }
  function handlesOf(s) {
    if (s.type === "arrow" || s.type === "line") return [["p1", s.x1, s.y1], ["p2", s.x2, s.y2]];
    if (s.type === "rect" || s.type === "ellipse") return [["nw", s.x, s.y], ["ne", s.x + s.w, s.y], ["sw", s.x, s.y + s.h], ["se", s.x + s.w, s.y + s.h]];
    return []; // pen strokes only move
  }
  // ⇧ on a line or arrow: the free end snaps to 15° steps around the fixed one, keeping its length
  function snap15(ax, ay, x, y) {
    const len = Math.hypot(x - ax, y - ay), step = Math.PI / 12;
    const a = Math.round(Math.atan2(y - ay, x - ax) / step) * step;
    return [Math.round(ax + Math.cos(a) * len), Math.round(ay + Math.sin(a) * len)];
  }
  function resizeShape(s, o, h, x, y, square) {
    if (h === "p1") { [s.x1, s.y1] = square ? snap15(o.x2, o.y2, x, y) : [x, y]; return; }
    if (h === "p2") { [s.x2, s.y2] = square ? snap15(o.x1, o.y1, x, y) : [x, y]; return; }
    const ax = h.includes("w") ? o.x + o.w : o.x, ay = h.includes("n") ? o.y + o.h : o.y; // the opposite corner stays put
    let w = Math.max(8, Math.abs(x - ax)), hh = Math.max(8, Math.abs(y - ay));
    if (square) w = hh = Math.max(w, hh);
    s.x = x < ax ? ax - w : ax; s.y = y < ay ? ay - hh : ay; s.w = w; s.h = hh;
  }
  function deleteSelected() {
    if (!selected) return;
    pushUndo();
    shapes = shapes.filter((s) => s.id !== selected);
    selected = null;
    renderInk();
    save();
  }
  function deleteNote(id, silent = false) {
    if (!silent) pushUndo();
    notes = notes.filter((n) => n.id !== id);
    renderPins();
    save();
  }
  let creating = false;
  async function createNote(x, y, about = null) {
    if (creating) return;
    creating = true;
    try {
      let n;
      try { n = (await req("POST", "/note/next")).n; } catch { n = Math.max(0, ...notes.map((k) => k.n)) + 1; }
      const note = { id: uid(), n, x, y, color: about ? about.color : ink.id, text: "", status: "draft", ctx: about && about.ctx ? about.ctx : ctxAtPoint(x, y), batch: null };
      if (about) note.shape = about.id;
      notes.push(note);
      renderPins();
      openPopover(note, true);
    } finally { creating = false; }
  }
  async function clearAll() {
    pushUndo();
    shapes = []; notes = []; selected = null; phase = "idle";
    renderInk(); renderPins(); renderToolbar();
    try { await req("POST", "/clear"); toast("Cleared. Fresh page.", "ok"); } catch (e) { toast(e.message === "busy" ? "Still sending, clear again in a moment." : `Couldn't clear: ${e.message}`); }
  }

  // ---------------------------------------------------------------------------
  // Toolbar
  // ---------------------------------------------------------------------------
  function applyInk() {
    host.style.setProperty("--ink", ink.hex);
    host.style.setProperty("--ink-dark", ink.dark);
    const cur = `url("data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='22' height='22' viewBox='0 0 22 22'><circle cx='11' cy='11' r='6.5' fill='${ink.hex}' stroke='rgba(10,8,14,.75)' stroke-width='2'/></svg>`)}") 11 11, crosshair`;
    host.style.setProperty("--cursor", tool === "note" ? "copy" : cur);
  }
  function setMode(m) {
    mode = m;
    host.classList.toggle("draw", m === "draw");
    host.classList.toggle("browse", m === "browse");
    for (const t of TOOLS) host.classList.toggle("t-" + t, m === "draw" && tool === t);
    if (m === "browse") { selected = null; renderSelection(); }
    renderToolbar();
  }
  function setTool(t) {
    tool = t;
    if (t !== "select") { selected = null; renderSelection(); }
    setMode("draw");
    applyInk();
  }
  function setLink(s) {
    linkState = s;
    host.classList.toggle("link-on", s === "on");
    host.classList.toggle("link-connecting", s === "connecting");
    host.classList.toggle("link-off", s === "off");
  }
  function sendLabel() {
    const unsent = totals.unsent;
    if (phase === "sending") return { label: "Sending…", cls: "sending", disabled: true };
    if (REMOTE && linkLost && unsent === 0 && openLocal()) return { label: "Reconnect", cls: "", disabled: false };
    if (phase === "sent" && totals.open > 0 && unsent === 0) return { label: "Claude is on it", cls: "sent", disabled: true };
    if (phase === "done" && unsent === 0) return { label: "All done", cls: "done", disabled: true };
    if (unsent === 0 && totals.notes + totals.shapes === 0) return { label: "Send to Claude", cls: "", disabled: true };
    if (totals.batches > 0 && unsent > 0) return { label: `Send ${unsent} more`, cls: "", disabled: false, count: unsent };
    return { label: "Send to Claude", cls: "", disabled: false, count: unsent };
  }
  let lastBar = "";
  function renderToolbar() {
    if (!bar) return;
    const s = sendLabel();
    const btn = (name, title, key, extra = "") =>
      `<button class="tb ${extra}" type="button" data-${name.startsWith("act:") ? "act" : "tool"}="${name.replace("act:", "")}" aria-label="${title}">${svgIcon(name.replace("act:", "") === "undo" ? "undo" : name.replace("act:", ""))}<span class="kbd">${title}${key ? `<b>${key}</b>` : ""}</span></button>`;
    const html = `
      <span class="grip" title="Drag">${svgIcon("grip", 16)}</span>
      <button class="tb mode${mode === "browse" ? " on" : ""}" type="button" data-act="mode" aria-label="Browse the page">${svgIcon("hand")}<span class="st"></span><span class="kbd">${mode === "browse" ? "Back to drawing" : "Browse the page"}<b>V · esc</b></span></button>
      <span class="sep"></span>
      ${btn("pen", "Pen", "P", tool === "pen" && mode === "draw" ? "on" : "")}
      ${btn("arrow", "Arrow", "A", tool === "arrow" && mode === "draw" ? "on" : "")}
      ${btn("line", "Line", "L", tool === "line" && mode === "draw" ? "on" : "")}
      ${btn("rect", "Box", "R", tool === "rect" && mode === "draw" ? "on" : "")}
      ${btn("ellipse", "Circle", "E", tool === "ellipse" && mode === "draw" ? "on" : "")}
      ${btn("note", "Note", "N", tool === "note" && mode === "draw" ? "on" : "")}
      ${btn("select", "Select", "S", tool === "select" && mode === "draw" ? "on" : "")}
      <span class="sep"></span>
      <span class="inks">${INKS.map((i, idx) => `<button class="inkb${ink.id === i.id ? " on" : ""}" type="button" data-ink="${i.id}" aria-label="${i.id} ink" title="${i.id} (${idx + 1})"></button>`).join("")}</span>
      <span class="sep"></span>
      <button class="tb" type="button" data-act="undo" aria-label="Undo" ${undo.length ? "" : "disabled"}>${svgIcon("undo")}<span class="kbd">Undo<b>⌘Z</b></span></button>
      <span class="sep"></span>
      <button class="tb" type="button" data-act="copy" aria-label="Copy image" ${!notes.length && !shapes.length ? "disabled" : ""}>${svgIcon("copy")}<span class="kbd">Copy image<b>C</b></span></button>
      ${REMOTE ? "" : `<button class="tb tgt${target.self ? "" : " away"}" type="button" data-act="target" aria-label="Send to which session" title="Sends to: ${esc(target.name)}">${svgIcon("term", 15)}<span class="tname">${esc(target.name)}</span></button>`}
      <button class="send ${s.cls}" type="button" data-act="send" ${s.disabled ? "disabled" : ""}><span class="live"></span><span class="label">${s.label}</span>${s.count || s.cls === "done" ? `<span class="cnt"><span class="num">${s.count || ""}</span>${svgIcon("check", 13)}</span>` : ""}</button>
      <button class="tb danger${clearArmed ? " armed" : ""}${phase === "done" && !clearArmed ? " glow" : ""}" type="button" data-act="clear" aria-label="Clear everything">${svgIcon("trash")}${clearArmed ? "<span>Sure?</span>" : `<span class="kbd">Clear all pages</span>`}</button>`;
    if (html !== lastBar) {
      lastBar = html;
      bar.innerHTML = th(html);
      for (const b of bar.querySelectorAll(".inkb")) b.style.setProperty("--c", (INKS.find((i) => i.id === b.dataset.ink) || INKS[0]).hex); // CSSOM, not a style attribute
    }
    // Rebuilding the bar (e.g. while sending) can take focus from an open note: give it back.
    if (popNote && !popover.classList.contains("hidden")) { const ta = popover.querySelector("textarea"); if (ta && root.activeElement !== ta) ta.focus({ preventScroll: true }); }
  }

  // ---------------------------------------------------------------------------
  // Toolbar position (draggable, remembered per origin)
  // ---------------------------------------------------------------------------
  const POS_KEY = "claude-annotate:bar";
  const NARROW = matchMedia("(max-width: 720px)"); // the CSS lays the bar out there; no dragging
  function restoreBarPos() {
    if (NARROW.matches) { bar.removeAttribute("style"); return; }
    try {
      const p = JSON.parse(localStorage.getItem(POS_KEY) || "null");
      if (p && typeof p.x === "number") placeBar(p.x, p.y);
    } catch { /* ignore */ }
  }
  function placeBar(x, y) {
    bar.style.animation = "none"; // the rise keyframes keep translateX(-50%) applied and would shift a positioned bar
    const w = bar.offsetWidth || 560, h = bar.offsetHeight || 48;
    x = clamp(x, 8, innerWidth - w - 8);
    y = clamp(y, 8, innerHeight - h - 8);
    bar.style.left = x + "px";
    bar.style.top = y + "px";
    bar.style.bottom = "auto";
    bar.style.transform = "none";
  }
  function bindDrag() {
    let start = null;
    bar.addEventListener("pointerdown", (e) => {
      if (!e.target.closest(".grip")) return;
      const r = bar.getBoundingClientRect();
      start = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      bar.classList.add("dragging");
      bar.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    bar.addEventListener("pointermove", (e) => { if (start) placeBar(e.clientX - start.dx, e.clientY - start.dy); });
    const stop = () => {
      if (!start) return;
      start = null;
      bar.classList.remove("dragging");
      const r = bar.getBoundingClientRect();
      try { localStorage.setItem(POS_KEY, JSON.stringify({ x: r.left, y: r.top })); } catch { /* ignore */ }
    };
    bar.addEventListener("pointerup", stop);
    bar.addEventListener("pointercancel", stop);
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  function bindEvents() {
    // Toolbar clicks (delegated; toolbar re-renders often)
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.tool) return setTool(b.dataset.tool);
      if (b.dataset.ink) { ink = INKS.find((i) => i.id === b.dataset.ink); applyInk(); if (mode !== "draw") setMode("draw"); renderToolbar(); return; }
      switch (b.dataset.act) {
        case "mode": return setMode(mode === "draw" ? "browse" : "draw");
        case "undo": return doUndo();
        case "send": return send();
        case "copy": return copyImage();
        case "target": return toggleMenu();
        case "clear": return armClear();
      }
    });
    menu.addEventListener("click", (e) => { const b = e.target.closest("button[data-sid]"); if (b) pickTarget(b.dataset.sid); });
    bindDrag();

    // Drawing
    svg.addEventListener("pointerdown", onDown);
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerup", onUp);
    svg.addEventListener("pointercancel", onUp);
    svg.addEventListener("contextmenu", (e) => { if (mode === "draw") e.preventDefault(); });

    // Pins: press opens the note, drag moves it (any mode)
    pinsLayer.addEventListener("pointerdown", (e) => {
      const handle = e.target.closest(".dot, .tag");
      const pin = e.target.closest(".pin");
      if (!handle || !pin || e.button !== 0) return;
      const n = notes.find((k) => k.id === pin.dataset.id);
      if (!n) return;
      e.preventDefault();
      e.stopPropagation();
      const [x, y] = toDoc(e);
      drag = { kind: "pin", n, pin, ox: n.x, oy: n.y, x, y, before: snapshot(), moved: false };
      handle.setPointerCapture(e.pointerId);
    });
    pinsLayer.addEventListener("pointermove", (e) => {
      if (!drag || drag.kind !== "pin") return;
      const [x, y] = toDoc(e);
      const dx = x - drag.x, dy = y - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      if (!drag.moved) { drag.moved = true; host.classList.add("dragging"); closePopover(); }
      drag.n.x = Math.round(drag.ox + dx); drag.n.y = Math.round(drag.oy + dy);
      drag.pin.style.left = drag.n.x + "px"; drag.pin.style.top = drag.n.y + "px";
    });
    const endPinDrag = () => {
      if (!drag || drag.kind !== "pin") return;
      const d = drag; drag = null;
      host.classList.remove("dragging");
      if (d.moved) { undo.push(d.before); if (undo.length > 60) undo.shift(); redo.length = 0; d.n.ctx = ctxAtPoint(d.n.x, d.n.y); renderPins(); save(); renderToolbar(); }
      else if (d.n.batch) openThread(d.n, true);
      else openPopover(d.n, false);
    };
    pinsLayer.addEventListener("pointerup", endPinDrag);
    pinsLayer.addEventListener("pointercancel", endPinDrag);

    // Keyboard
    window.addEventListener("keydown", onKey, true);

    // Keep things aligned
    window.addEventListener("scroll", placePopover, { passive: true });
    window.addEventListener("resize", () => { sizeDoc(); placePopover(); restoreBarPos(); }, { passive: true });
    const ro = new ResizeObserver(() => sizeDoc());
    ro.observe(document.documentElement);
    if (document.body) ro.observe(document.body);
    setInterval(() => {
      if (!host.isConnected) document.documentElement.appendChild(host); // hydration or innerHTML replaced <html>'s children
      ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body); // idempotent; re-arms after a body swap
      sizeDoc();
    }, 1500);

    // SPA navigation: same document, new URL → reload state for the new URL. This world can't
    // wrap the page's history.pushState, so watch the URL (cheap) plus the events that do reach us.
    const fire = () => setTimeout(onUrlChange, 50);
    window.addEventListener("popstate", fire);
    window.addEventListener("hashchange", fire);
    setInterval(onUrlChange, 400);
  }
  let currentUrl = pageUrl();
  function onUrlChange() {
    if (pageUrl() === currentUrl) return;
    const left = currentUrl;
    currentUrl = pageUrl();
    if (REMOTE && unsentOn(left)) { let where = left; try { where = new URL(left).pathname; } catch { /* keep it */ } toast(`Unsent marks wait on ${where}. Go back there to send them.`); }
    closePopover();
    selected = null;
    hydrate();
  }

  // Touch: one finger draws, two fingers scroll the page (and cancel the stroke the first finger began).
  const touches = new Map(); // pointerId -> [clientX, clientY]
  let noteTap = null; // a finger down with the note tool: the note is placed when it lifts
  let pan = null; // { x, y } midpoint of the two fingers
  const mid = () => { const v = [...touches.values()]; return { x: (v[0][0] + v[1][0]) / 2, y: (v[0][1] + v[1][1]) / 2 }; };
  function onDown(e) {
    hideChip();
    if (e.pointerType === "touch" && mode === "draw") {
      touches.set(e.pointerId, [e.clientX, e.clientY]);
      if (touches.size >= 2) {
        e.preventDefault();
        noteTap = null;
        if (draft) { draft = null; renderDraft(); }
        if (drag && drag.kind === "shape") { translateShape(drag.s, drag.orig, 0, 0); renderShape(drag.s); drag = null; }
        if (touches.size === 2) pan = mid();
        return;
      }
    }
    if (mode !== "draw" || e.button !== 0) return;
    if (!popover.classList.contains("hidden")) { commitPopover(); }
    const [x, y] = toDoc(e);
    if (tool === "note") {
      e.preventDefault();
      if (e.pointerType === "touch") { noteTap = { id: e.pointerId, x, y }; return; } // on lift: a second finger turns it into a scroll
      createNote(x, y); return;
    }
    if (tool === "select") {
      const g = e.composedPath().find((n) => n instanceof Element && n.classList && n.classList.contains("shape"));
      selected = g ? g.dataset.id : null;
      renderInk();
      if (selected) {
        const s = shapes.find((k) => k.id === selected);
        drag = { kind: "shape", s, orig: JSON.parse(JSON.stringify(s)), x, y, before: snapshot(), moved: false };
        svg.setPointerCapture(e.pointerId);
        e.preventDefault();
      }
      return;
    }
    e.preventDefault();
    svg.setPointerCapture(e.pointerId);
    if (tool === "pen") draft = { id: uid(), type: "pen", color: ink.id, points: [[x, y]] };
    else if (tool === "arrow" || tool === "line") draft = { id: uid(), type: tool, color: ink.id, x1: x, y1: y, x2: x, y2: y };
    else draft = { id: uid(), type: tool, color: ink.id, x, y, w: 0, h: 0, _ox: x, _oy: y };
    sizeDoc();
    renderDraft();
  }
  let drag = null; // { kind: "shape"|"pin", ... } while something is being moved
  function onMove(e) {
    if (e.pointerType === "touch" && touches.has(e.pointerId)) {
      touches.set(e.pointerId, [e.clientX, e.clientY]);
      if (pan && touches.size === 2) { const m = mid(); scrollBy(pan.x - m.x, pan.y - m.y); pan = m; return; }
    }
    if (drag && drag.kind === "shape") {
      const [x, y] = toDoc(e);
      const dx = x - drag.x, dy = y - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      host.classList.add("dragging");
      if (drag.handle) resizeShape(drag.s, drag.orig, drag.handle, x, y, e.shiftKey);
      else translateShape(drag.s, drag.orig, dx, dy);
      renderShape(drag.s);
      return;
    }
    if (!draft) return;
    const [x, y] = toDoc(e);
    if (draft.type === "pen") {
      const l = draft.points[draft.points.length - 1];
      if (Math.hypot(x - l[0], y - l[1]) >= 2.5) draft.points.push([x, y]);
    } else if (draft.type === "arrow" || draft.type === "line") { [draft.x2, draft.y2] = e.shiftKey ? snap15(draft.x1, draft.y1, x, y) : [x, y]; }
    else {
      draft.x = Math.min(draft._ox, x); draft.y = Math.min(draft._oy, y);
      draft.w = Math.abs(x - draft._ox); draft.h = Math.abs(y - draft._oy);
      if (e.shiftKey) { const m = Math.max(draft.w, draft.h); draft.w = draft.h = m; }
    }
    renderDraft();
  }
  function onUp(e) {
    if (e && e.pointerType === "touch") {
      touches.delete(e.pointerId);
      if (noteTap && noteTap.id === e.pointerId) { const t = noteTap; noteTap = null; if (!pan) createNote(t.x, t.y); return; }
      if (pan) { if (touches.size < 2) pan = null; if (draft) { draft = null; renderDraft(); } return; } // the rest of a pan never becomes a stroke
    }
    if (drag && drag.kind === "shape") {
      const d = drag; drag = null;
      host.classList.remove("dragging");
      if (d.moved) { undo.push(d.before); if (undo.length > 60) undo.shift(); redo.length = 0; d.s.ctx = ctxForShape(d.s); renderInk(); save(); renderToolbar(); }
      return;
    }
    if (!draft) return;
    const d = draft; draft = null;
    let ok = false;
    if (d.type === "pen") ok = d.points.length >= 3;
    else if (d.type === "arrow" || d.type === "line") ok = Math.hypot(d.x2 - d.x1, d.y2 - d.y1) >= 12;
    else { ok = d.w >= 8 && d.h >= 8; delete d._ox; delete d._oy; }
    if (ok) addShape(d); else renderDraft();
  }
  function onKey(e) {
    if (RENDER_ONLY || !e.isTrusted) return; // the page can dispatch keys; only the person's count
    let target = e.composedPath()[0];
    const inOurs = host && (target === host || root.contains(target));
    if (target === host) target = root.activeElement || host; // closed root: the window only sees the host, ask the root what has focus
    const editing = target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    if (editing && !inOurs) return; // the page's own inputs
    if (inOurs && editing) return; // our textarea handles itself
    const meta = e.metaKey || e.ctrlKey;
    if (meta && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
    if (meta && e.key === "Enter") { e.preventDefault(); send(); return; }
    if (meta || e.altKey) return;
    // A thread balloon is open (Claude's reply opened it without focus): typing goes to the reply box,
    // not to the one-letter tool shortcuts.
    if (popKind === "thread" && popNote && !popover.classList.contains("hidden") && e.key.length === 1) {
      const ta = popover.querySelector("textarea");
      if (ta && !ta.disabled) { ta.focus({ preventScroll: true }); return; } // the key lands in it
    }
    const k = e.key.toLowerCase();
    if (e.key === "Escape" && menu && !menu.classList.contains("hidden")) { closeMenu(); return; }
    if (e.key === "Escape") { if (clearArmed) disarmClear(); else if (mode === "draw") setMode("browse"); return; } // never steals the page's own Escape
    if (mode === "browse" && !(k in KEYS) && k !== "v" && k !== "c") return;
    if (k === "v") { setMode(mode === "draw" ? "browse" : "draw"); return; }
    if (k in KEYS) { setTool(KEYS[k]); return; }
    if (k === "c") { e.preventDefault(); copyImage(); return; }
    if (/^[1-4]$/.test(k)) { ink = INKS[Number(k) - 1]; applyInk(); renderToolbar(); return; }
    if ((e.key === "Backspace" || e.key === "Delete") && selected) { e.preventDefault(); deleteSelected(); }
  }

  // ---------------------------------------------------------------------------
  // Send / clear
  // ---------------------------------------------------------------------------
  async function send() {
    if (REMOTE) return remoteSend();
    if (phase === "sending") return;
    if (!popover.classList.contains("hidden")) commitPopover();
    phase = "sending";
    renderToolbar();
    clearTimeout(saveTimer);
    try { await req("PUT", "/state", { url: pageUrl(), shapes, notes }); } catch { /* fallthrough */ }
    try {
      const r = await req("POST", "/send", { url: pageUrl() });
      // Only what the server put in the batch: a note opened while it was building is still unsent.
      const sent = new Set(r.ids || []);
      for (const n of notes) if (!n.batch && sent.has(n.id)) { n.batch = r.batch; n.status = "pending"; }
      for (const s of shapes) if (!s.batch && sent.has(s.id)) s.batch = r.batch;
      totals = r.totals || totals;
      phase = "sent";
      renderPins();
      renderToolbar();
      wigglePins();
      rim.classList.remove("flash"); void rim.offsetWidth; rim.classList.add("flash");
      const where = r.pages > 1 ? ` across ${r.pages} pages` : "";
      const what = [r.notes ? `${r.notes} note${r.notes === 1 ? "" : "s"}` : "", r.marks ? `${r.marks} mark${r.marks === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ") || "it";
      const heard = r.listening === false ? ` That session isn't listening: if nothing happens there, type /annotate:annotate pull in it.` : " The pins update as Claude works.";
      toast(`Sent ${what}${where} to ${r.to || "Claude"}.${heard}`, "ok");
      // The server cannot tell whether the channel is on. If nothing comes back, say what to do.
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => { if (phase === "sent") toast("Nothing from Claude yet? In the session, type /annotate:annotate pull."); }, 20000);
    } catch (e) {
      phase = "idle";
      renderToolbar();
      if (/that session is gone/.test(e.message)) {
        // The picked session closed: fall back to this one and say so, instead of a raw error.
        req("PUT", "/target", { url: pageUrl(), target: "self" }).then((r) => { target = r.target; renderToolbar(); }).catch(() => {});
        toast("That session closed. This page sends to this session again; pick another one if you like.");
      } else toast(e.message === "Nothing to send yet." ? "Draw something or drop a note first." : e.message === "busy" ? "Still sending the last batch, one moment." : `Couldn't send: ${e.message}`);
    }
  }
  // Copy: one PNG of the page with the marks and notes, for pasting into any chat.
  // The ClipboardItem gets a promise so the write happens inside this click's user activation.
  let copying = false;
  async function copyImage() {
    if (copying) return;
    if (!popover.classList.contains("hidden")) commitPopover();
    copying = true;
    clearTimeout(saveTimer);
    const png = (async () => {
      try { await req("PUT", "/state", { url: pageUrl(), shapes, notes }); } catch { /* the overlay still has them */ }
      if (REMOTE) {
        // What the person sees, drawn by this browser.
        const d = docSize(), top = Math.round(scrollY), h = Math.min(innerHeight, d.h - top || innerHeight);
        const c = await pageCanvas(Math.min(innerWidth, d.w), top, Math.max(1, h));
        drawMarks(c.getContext("2d"), top, notes, shapes);
        const b = await toPng(c);
        if (!b) throw new Error("the page didn't allow a picture");
        return b;
      }
      if (BRIDGE) {
        const r = await call("POST", "/copy", { url: pageUrl() });
        const bin = atob(r.png), bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Blob([bytes], { type: "image/png" });
      }
      throw new Error("no link to the session");
    })();
    try {
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error("no clipboard");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      toast("Copied. Paste it into any chat.", "ok");
    } catch (e) {
      // No clipboard access (http on a non-local host, or the browser said no): hand over the file instead.
      try {
        const blob = await png;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `annotate-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        toast("Couldn't copy, downloaded the image instead.");
      } catch (e2) {
        toast(`Couldn't copy: ${e2.message}`);
      }
    } finally {
      copying = false;
    }
  }
  // ---------------------------------------------------------------------------
  // Remote mode: Send straight to the gateway, with a token for this site
  // ---------------------------------------------------------------------------
  // The first Send on a site opens the gateway's own window (another origin, holding the device's
  // pairing), where the person approves this origin. The token it hands back works for this origin
  // only, until the pairing ends; it is kept in this site's storage so the next page load needs no window.
  const SITE_KEY = `claude-annotate:${ORIGIN}`;
  let siteTok = null;
  // Read again before asking: another tab of this site may have connected it meanwhile.
  function loadTok() {
    try { const t = JSON.parse(localStorage.getItem(SITE_KEY) || "null"); if (t && /^[a-f0-9]{64}$/.test(t.token) && t.exp > Date.now()) siteTok = t; } catch { /* no storage here */ }
    return siteTok;
  }
  loadTok();
  const storeTok = (t) => { siteTok = t; try { if (t) localStorage.setItem(SITE_KEY, JSON.stringify(t)); else localStorage.removeItem(SITE_KEY); } catch { /* memory only */ } };
  // A token that failed: forget it here, and in storage only if storage still holds that one.
  function dropTok(tok) {
    if (siteTok && siteTok.token === tok) siteTok = null;
    try { const t = JSON.parse(localStorage.getItem(SITE_KEY) || "null"); if (t && t.token === tok) localStorage.removeItem(SITE_KEY); } catch { /* ignore */ }
  }
  const authErr = (m) => Object.assign(new Error(m), { auth: true });
  // Sites whose CSP (connect-src) doesn't let this page call the gateway: the gateway's window relays.
  let cspBlocked = false;
  if (REMOTE) {
    document.addEventListener("securitypolicyviolation", (e) => { if (String(e.blockedURI || "").startsWith(ORIGIN) && /connect-src|default-src/.test(e.effectiveDirective || e.violatedDirective || "")) cspBlocked = true; });
    // A probe at load: is the gateway blocked by CSP, and is the stored token still alive? A dead one
    // (revoke, session restart) is forgotten now, so the first Send asks to connect instead of failing.
    fetch(`${ORIGIN}/r/t/progress`, { mode: "cors", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", headers: siteTok ? { Authorization: `Bearer ${siteTok.token}` } : {} })
      .then((r) => { if (r.status === 401 && siteTok) dropTok(siteTok.token); }).catch(() => {});
  }
  let relayWin = null, relayReady = false, callSeq2 = 0; // a flag here: properties can't be set on another origin's window
  const relayCalls = new Map();
  const relayAlive = () => !!relayWin && !relayWin.closed && relayReady;
  window.addEventListener("message", (e) => {
    if (!relayWin || e.source !== relayWin || e.origin !== ORIGIN || !e.data) return;
    const d = e.data;
    if (d.type === "ca-relay-ready") relayReady = true;
    if (d.type === "ca-result" && relayCalls.has(d.id)) { const f = relayCalls.get(d.id); relayCalls.delete(d.id); f(d); }
  });
  setInterval(() => { if (relayWin && relayWin.closed) { relayWin = null; relayReady = false; for (const [, f] of relayCalls) f({ ok: false, status: 0, error: "the Annotate window was closed" }); relayCalls.clear(); } }, 700);
  function relayCall(method, p, body) {
    if (!relayAlive()) return Promise.reject(authErr("the Annotate window that carries this site's sends was closed; tap Send or Reconnect to open it again"));
    const id = ++callSeq2;
    return new Promise((resolve) => { relayCalls.set(id, resolve); relayWin.postMessage({ type: "ca-call", id, method, path: p, body }, ORIGIN); });
  }
  async function site(method, p, body) {
    if (!siteTok) throw authErr("this site isn't connected; tap Send to connect it");
    const tok = siteTok.token;
    if (cspBlocked) {
      const r = await relayCall(method, p, body);
      if (r.ok) return r.body;
      if (r.status === 401) { dropTok(tok); throw authErr("this site's connection ended; tap Send to connect it again (if the pairing ended, run /annotate:annotate remote for a new link)"); }
      if (!r.status) throw authErr(r.error || "the Annotate window was closed");
      throw new Error(r.error || `error ${r.status}`);
    }
    let r;
    try {
      r = await fetch(`${ORIGIN}/r/t/${p}`, { method, mode: "cors", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
        headers: body ? { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" } : { Authorization: `Bearer ${tok}` }, body: body ? JSON.stringify(body) : undefined });
    } catch {
      if (cspBlocked) throw authErr("this site's security policy blocks direct sends; tap Send again to send through an Annotate window");
      throw new Error("couldn't reach the Claude session");
    }
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { dropTok(tok); throw authErr("this site's connection ended; tap Send to connect it again (if the pairing ended, run /annotate:annotate remote for a new link)"); }
    if (!r.ok) throw new Error(j.error || `error ${r.status}`);
    return j;
  }
  // Must run inside the tap: browsers block windows opened later. Resolves once this site has a token
  // (and, when the site's CSP needs it, once the window is ready to relay).
  function connectSite() {
    loadTok();
    const needRelay = cspBlocked && !relayAlive();
    if (siteTok && !needRelay) return null;
    let w = null;
    try { w = window.open(`${ORIGIN}/r/connect`, `ca-connect-${uid()}`); } catch { w = null; } // a fresh name: no other script can look it up
    if (!w) return Promise.reject(new Error("this browser blocked the Annotate window. Allow pop-ups for this site and tap again"));
    if (needRelay) { relayWin = w; relayReady = false; }
    return new Promise((resolve, reject) => {
      let over = false;
      const done = (fn, v) => { if (over) return; over = true; window.removeEventListener("message", on); clearInterval(iv); clearTimeout(t); fn(v); };
      const on = (e) => {
        if (e.source !== w || e.origin !== ORIGIN || !e.data) return;
        const d = e.data;
        if (d.type === "ca-ready") w.postMessage(needRelay && siteTok ? { type: "ca-relay", token: siteTok.token } : { type: "ca-connect", relay: needRelay }, ORIGIN);
        else if (d.type === "ca-token" && /^[a-f0-9]{64}$/.test(String(d.token))) { storeTok({ token: String(d.token), exp: Number(d.exp) || Date.now() + 864e5 }); if (!needRelay) done(resolve); }
        else if (d.type === "ca-relay-ready") { relayReady = true; done(resolve); }
        else if (d.type === "ca-cancel") done(reject, new Error("this site wasn't connected"));
      };
      const iv = setInterval(() => { if (w.closed) setTimeout(() => done(reject, new Error("the Annotate window was closed")), 400); }, 500);
      const t = setTimeout(() => done(reject, new Error("the Annotate window didn't answer")), 10 * 60 * 1000);
      window.addEventListener("message", on);
    });
  }
  // Claude's progress on this page's batches, straight from the gateway while any is open.
  let polling = false, pollSeq = -1, linkLost = false;
  const openLocal = () => [...local.batches].some((b) => !local.done.has(b));
  async function pollLoop() {
    if (polling) return;
    polling = true;
    let fails = 0;
    while (siteTok && openLocal() && !linkLost) {
      try {
        const r = await site("GET", `poll?since=${pollSeq}`);
        fails = 0;
        pollSeq = r.seq;
        for (const ev of r.events || []) { if (!ev || typeof ev !== "object") continue; if (ev.type === "done" && ev.batch != null) local.done.add(ev.batch); onEvent(ev); }
      } catch (e) {
        if (e.auth) { linkLost = true; renderToolbar(); toast("Lost the link to Claude for this site. Tap Reconnect to follow the open notes again."); break; }
        if (++fails === 3) toast("Can't reach the Claude session right now. Still trying…");
        if (fails >= 20) { linkLost = true; renderToolbar(); toast("Still can't reach the Claude session. Tap Reconnect when it's back."); break; } // about a minute
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    if (!siteTok && openLocal() && !linkLost) { linkLost = true; renderToolbar(); }
    polling = false;
  }
  // Reconnect: connect again if needed, catch up on where the open batches stand, follow them again.
  // Batches the session no longer knows (it restarted, or the device was revoked) are marked lost.
  // Batch ids start again at 1 when the session restarts: batches from an earlier run are retired
  // (open notes marked lost, ids set aside) so a new batch with the same id isn't mistaken for them.
  let run = null;
  function retireRun(newRun) {
    if (run && newRun && newRun !== run) {
      for (const n of notes) if (n.batch && typeof n.batch === "number") {
        if (!local.done.has(n.batch) && n.status !== "done" && n.status !== "skipped") { n.status = "skipped"; n.result = "lost: the session restarted"; updatePin(n); }
        n.batch = `old-${run}-${n.batch}`;
      }
      for (const sh of shapes) if (sh.batch && typeof sh.batch === "number") sh.batch = `old-${run}-${sh.batch}`;
      local.batches.clear(); local.done.clear();
    }
    if (newRun) run = newRun;
  }
  async function catchUp() {
      const r = await site("GET", "progress");
      retireRun(r.run);
      const known = new Map((r.batches || []).map((b) => [b.batch, b]));
      for (const id of [...local.batches].filter((b) => !local.done.has(b))) {
        const b = known.get(id);
        for (const n of notes.filter((k) => k.batch === id)) {
          if (!b && (n.status === "done" || n.status === "skipped")) continue; // finished before the link was lost
          if (!b) { n.status = "skipped"; n.result = "lost: the session restarted or this device was revoked"; updatePin(n); continue; }
          const p = b.progress && b.progress[n.n];
          const srv = b.threads && b.threads[n.n];
          if (Array.isArray(srv) && srv.length >= (n.thread || []).length) n.thread = srv.map((m) => ({ from: m.from === "claude" ? "claude" : "user", text: String(m.text || "") }));
          if (p) { n.status = p.status; n.result = p.message || n.result; } else if (b.done && (n.status === "pending" || n.status === "working")) n.status = "done";
          updatePin(n);
        }
        if (!b || b.done) local.done.add(id);
      }
      linkLost = false;
      pollSeq = r.seq;
  }
  async function reconnect(connecting) {
    phase = "sending"; renderToolbar();
    try {
      if (connecting) await connecting;
      await catchUp();
      totals = localTotals();
      phase = openLocal() ? "sent" : "done";
      renderToolbar();
      toast(openLocal() ? "Reconnected. Following Claude again." : "Reconnected. Nothing left open.", "ok");
      pollLoop();
    } catch (e) {
      phase = "sent"; renderToolbar();
      toast(`Couldn't reconnect: ${e.message}.`);
    }
  }
  const plain = (x) => JSON.parse(JSON.stringify(x));
  if (REMOTE) window.addEventListener("beforeunload", (e) => { if (unsentOn(pageUrl())) { e.preventDefault(); e.returnValue = ""; } }); // marks live only in this page until Send
  function remoteSend() {
    if (phase === "sending") return;
    if (!popover.classList.contains("hidden")) commitPopover();
    const ns = notes.filter((n) => !n.batch), ss = shapes.filter((s) => !s.batch);
    if (!ns.length && !ss.length && linkLost) { let c; try { c = connectSite(); } catch (e) { c = Promise.reject(e); } reconnect(c); return; }
    if (!ns.length && !ss.length) { toast("Draw something or drop a note first."); return; }
    const connecting = connectSite();
    phase = "sending";
    renderToolbar();
    // Old batches settle first when the link was lost, so stale pins don't stay pending.
    (async () => { if (connecting) await connecting; if (linkLost || (openLocal() && !polling)) await catchUp(); await runRemoteSend(ns, ss); })().catch((e) => {
      phase = "idle"; renderToolbar();
      toast(`Not sent: ${e.message}.`);
    });
  }
  const b64 = (blob) => (blob instanceof Blob ? new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1] || null); r.onerror = () => res(null); r.readAsDataURL(blob); }) : Promise.resolve(null));
  async function runRemoteSend(ns, ss) {
    const num = await site("POST", "numbers", { count: ns.length, after: notes.reduce((m, k) => (k.batch && k.n > m ? k.n : m), 0) });
    retireRun(num.run); // a restarted session: earlier batches are set aside before this one takes an id
    // The session's note numbers, before the picture, so the pins in it match the batch.
    ns.sort((a, b) => a.n - b.n).forEach((n, i) => { n.n = Number(num.first) + i; });
    renderPins();
    save();
    const shot = await captureForSend(ns, ss);
    const crops = [];
    for (const c of shot.crops) crops.push({ clip: c.clip, notes: c.notes, shapes: c.shapes, png: await b64(c.png) });
    if (!polling && Number.isInteger(num.seq)) pollSeq = num.seq;
    const r = await site("POST", "batch", { url: pageUrl(), viewport: { w: innerWidth, h: innerHeight }, doc: shot.doc, top: shot.top, notes: ns.map(plain), shapes: ss.map(plain), overview: await b64(shot.overview), crops });
    if (!shot.overview) toast("This page didn't allow a picture of it. The notes still name the elements.");
    const sent = new Set(Array.isArray(r.ids) ? r.ids : []);
    for (const n of notes) if (!n.batch && sent.has(n.id)) { n.batch = r.batch; n.status = "pending"; if (r.nums && Number.isInteger(r.nums[n.id])) n.n = r.nums[n.id]; }
    for (const s of shapes) if (!s.batch && sent.has(s.id)) s.batch = r.batch;
    local.batches.add(r.batch);
    save();
    totals = localTotals();
    phase = local.done.has(r.batch) ? "done" : "sent";
    renderPins(); renderToolbar(); wigglePins();
    rim.classList.remove("flash"); void rim.offsetWidth; rim.classList.add("flash");
    const what = [r.notes ? `${r.notes} note${r.notes === 1 ? "" : "s"}` : "", r.marks ? `${r.marks} mark${r.marks === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ") || "it";
    linkLost = false;
    toast(`Sent ${what} to ${r.to || "Claude"}.${r.listening === false ? " If nothing happens, type /annotate:annotate pull in that session." : " The pins update as Claude works."}`, "ok");
    pollLoop();
  }

  // The page as this browser draws it (modern-screenshot, loaded with this script), without our
  // toolbar, with the marks painted on top. Pages that refuse it (CSP on images, a tainted canvas)
  // get no picture; the batch says so.
  const SHOT_MAX_H = 6000;
  function pageBg() {
    for (const e of [document.body, document.documentElement]) {
      const c = e && getComputedStyle(e).backgroundColor;
      if (c && c !== "transparent" && !/rgba\(0, 0, 0, 0\)/.test(c)) return c;
    }
    return "#ffffff";
  }
  async function pageCanvas(w, top, h) {
    const ms = CFG.shot;
    if (!ms || typeof ms.domToCanvas !== "function") throw new Error("no capture in this browser");
    return ms.domToCanvas(document.documentElement, { width: w, height: h, scale: 1, backgroundColor: pageBg(), timeout: 15000, filter: (n) => n !== host, style: top ? { transform: `translateY(-${top}px)` } : null });
  }
  const toPng = (c) => new Promise((res) => { try { c.toBlob((b) => res(b && b.type === "image/png" ? b : null), "image/png"); } catch { res(null); } });
  function roundRect(p, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    p.moveTo(x + r, y); p.arcTo(x + w, y, x + w, y + h, r); p.arcTo(x + w, y + h, x, y + h, r); p.arcTo(x, y + h, x, y, r); p.arcTo(x, y, x + w, y, r); p.closePath();
  }
  function wrap(g, text, max) {
    const out = [];
    let line = "";
    for (const word of String(text).split(/\s+/)) {
      const t = line ? `${line} ${word}` : word;
      if (g.measureText(t).width > max && line) { out.push(line); line = word; } else line = t;
      if (out.length === 4) break;
    }
    if (line && out.length < 4) out.push(line);
    return out.length ? out : ["…"];
  }
  function drawMarks(g, top, ns, ss) {
    g.save();
    g.translate(0, -top);
    g.lineCap = "round"; g.lineJoin = "round";
    for (const s of ss) {
      const hex = (INKS.find((i) => i.id === s.color) || INKS[0]).hex;
      const paths = [];
      let head = null;
      if (s.type === "pen") paths.push(new Path2D(penPath(s.points)));
      else if (s.type === "rect") { const p = new Path2D(); roundRect(p, s.x, s.y, s.w, s.h, 8); paths.push(p); }
      else if (s.type === "ellipse") { const p = new Path2D(); p.ellipse(s.x + s.w / 2, s.y + s.h / 2, s.w / 2, s.h / 2, 0, 0, Math.PI * 2); paths.push(p); }
      else if (s.type === "arrow") { const a = arrowParts(s); paths.push(new Path2D(a.line)); head = new Path2D(`M${a.head.split(" ").join(" L")} Z`); }
      else if (s.type === "line") paths.push(new Path2D(`M${s.x1} ${s.y1} L${s.x2} ${s.y2}`));
      for (const p of paths) { g.strokeStyle = "rgba(10,8,14,.42)"; g.lineWidth = 7; g.stroke(p); g.strokeStyle = hex; g.lineWidth = 3.5; g.stroke(p); }
      if (head) { g.fillStyle = hex; g.fill(head); g.strokeStyle = "rgba(10,8,14,.42)"; g.lineWidth = 2; g.stroke(head); }
    }
    for (const n of ns) {
      const k = INKS.find((i) => i.id === n.color) || INKS[0];
      g.font = '500 12.5px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
      g.textBaseline = "top"; g.textAlign = "start";
      const lines = wrap(g, n.text || "…", 240);
      const tw = Math.max(...lines.map((l) => g.measureText(l).width)) + 20, th = lines.length * 16 + 10;
      const tag = new Path2D(); roundRect(tag, n.x + 20, n.y - 13, tw, th, 12);
      g.fillStyle = "rgba(20,17,26,.9)"; g.fill(tag);
      g.fillStyle = "#F4F1F7"; lines.forEach((l, i) => g.fillText(l, n.x + 30, n.y - 7 + i * 16));
      g.beginPath(); g.arc(n.x, n.y, 17.5, 0, Math.PI * 2); g.fillStyle = "rgba(20,17,26,.9)"; g.fill();
      g.beginPath(); g.arc(n.x, n.y, 15, 0, Math.PI * 2); g.fillStyle = k.hex; g.fill();
      g.fillStyle = k.dark; g.font = '700 13px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
      g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(String(n.n), n.x, n.y + 0.5);
    }
    g.restore();
  }
  // Same grouping as the server's batches for the desktop (server/index.mjs, clusterItems): marks
  // close together share one crop, at least 720×440, inside the document.
  function clusters(ns, ss, doc) {
    const pad = (b, p) => ({ x: b.x - p, y: b.y - p, w: b.w + 2 * p, h: b.h + 2 * p });
    const over = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const uni = (a, b) => { const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y); return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y }; };
    let cs = [...ns.map((n) => ({ box: pad({ x: n.x - 24, y: n.y - 24, w: 248, h: 48 }, 160), notes: [n], shapes: [] })), ...ss.map((s) => ({ box: pad(bbox(s), 120), notes: [], shapes: [s] }))];
    for (let merged = true; merged;) {
      merged = false;
      outer: for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
        if (over(cs[i].box, cs[j].box)) { cs[i] = { box: uni(cs[i].box, cs[j].box), notes: [...cs[i].notes, ...cs[j].notes], shapes: [...cs[i].shapes, ...cs[j].shapes] }; cs.splice(j, 1); merged = true; break outer; }
      }
    }
    return cs.map((c) => {
      let { x, y, w, h } = c.box;
      if (w < 720) { x -= (720 - w) / 2; w = 720; }
      if (h < 440) { y -= (440 - h) / 2; h = 440; }
      w = Math.round(Math.min(w, doc.w)); h = Math.round(Math.min(h, doc.h));
      x = Math.round(clamp(x, 0, doc.w - w)); y = Math.round(clamp(y, 0, doc.h - h));
      return { ...c, clip: { x, y, width: Math.max(1, w), height: Math.max(1, h) } };
    });
  }
  async function captureForSend(ns, ss) {
    const d = docSize();
    let top = 0, h = d.h;
    if (h > SHOT_MAX_H) {
      // A very long page: the stretch around the marks.
      const ys = [...ns.map((n) => [n.y - 60, n.y + 60]), ...ss.map((s) => { const b = bbox(s); return [b.y, b.y + b.h]; })];
      const c = (Math.min(...ys.map((v) => v[0])) + Math.max(...ys.map((v) => v[1]))) / 2;
      top = Math.round(clamp(c - SHOT_MAX_H / 2, 0, d.h - SHOT_MAX_H));
      h = SHOT_MAX_H;
    }
    let canvas = null;
    try { canvas = await pageCanvas(d.w, top, h); } catch { canvas = null; }
    if (!canvas) return { overview: null, top, crops: [], doc: d };
    drawMarks(canvas.getContext("2d"), top, ns, ss);
    const overview = await toPng(canvas);
    if (!overview) return { overview: null, top, crops: [], doc: d };
    const crops = [];
    for (const c of clusters(ns, ss, d)) {
      const y0 = Math.max(c.clip.y, top), y1 = Math.min(c.clip.y + c.clip.height, top + h);
      if (y1 - y0 < 10) continue;
      const cut = document.createElement("canvas");
      cut.width = c.clip.width; cut.height = y1 - y0;
      cut.getContext("2d").drawImage(canvas, c.clip.x, y0 - top, c.clip.width, y1 - y0, 0, 0, c.clip.width, y1 - y0);
      const png = await toPng(cut);
      if (png) crops.push({ clip: { x: c.clip.x, y: y0, width: c.clip.width, height: y1 - y0 }, notes: c.notes.map((x) => x.id), shapes: c.shapes.map((x) => x.id), png });
    }
    return { overview, top, crops, doc: d };
  }

  // Session picker: every live session that has the plugin, from the registry (names only; the
  // bridge keeps the tokens). The choice is per page and lives on this session's bridge.
  async function toggleMenu() {
    if (!menu.classList.contains("hidden")) return closeMenu();
    let list;
    try { list = await req("GET", "/sessions"); } catch (e) { return toast(`Couldn't list sessions: ${e.message}`); }
    const items = list.sessions.map((x) => `<button type="button" data-sid="${esc(x.id)}" class="${x.id === target.id ? "on" : ""}" role="menuitemradio" aria-checked="${x.id === target.id}"><span class="ck">${x.id === target.id ? svgIcon("check", 14) : ""}</span><span class="nm">${esc(x.name)}${x.self ? " · this browser" : x.listening ? "" : " · not listening"}</span><span class="cw">${esc(x.cwd || "")}</span></button>`).join("");
    menu.innerHTML = th(`<div class="mh">Send this page to</div>${items}`);
    const r = bar.getBoundingClientRect();
    menu.style.left = `${clamp(r.right - 340, 12, innerWidth - 240)}px`;
    menu.style.bottom = `${innerHeight - r.top + 8}px`;
    menu.classList.remove("hidden");
  }
  function closeMenu() { menu.classList.add("hidden"); menu.innerHTML = th(""); }
  async function pickTarget(id) {
    closeMenu();
    try {
      const r = await req("PUT", "/target", { url: pageUrl(), target: id });
      target = r.target;
      renderToolbar();
      toast(`This page now sends to ${target.name}.`, "ok");
    } catch (e) { toast(`Couldn't switch: ${e.message}`); }
  }

  function armClear() {
    if (clearArmed) { disarmClear(); clearAll(); return; }
    clearArmed = setTimeout(disarmClear, 2200);
    renderToolbar();
  }
  function disarmClear() { clearTimeout(clearArmed); clearArmed = null; renderToolbar(); }

  // ---------------------------------------------------------------------------
  // Toasts / ticker
  // ---------------------------------------------------------------------------
  function toast(text, kind = "") {
    const t = el("div", `toast ${kind}`, `${svgIcon(kind === "ok" ? "check" : "note", 16)}<span>${esc(text)}</span>`);
    toasts.appendChild(t);
    setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 260); }, kind === "ok" ? 3800 : 6000);
  }
  let tickerTimer = null;
  function tick(text, mono) {
    ticker.innerHTML = th(mono ? `Claude · <span class="mono">${esc(text)}</span>` : esc(text));
    ticker.classList.add("show");
    clearTimeout(tickerTimer);
    tickerTimer = setTimeout(() => ticker.classList.remove("show"), 6000);
  }

  // ---------------------------------------------------------------------------
  // Server link
  // ---------------------------------------------------------------------------
  async function hydrate() {
    try {
      const r = await req("GET", `/state?url=${encodeURIComponent(pageUrl())}`);
      req("GET", `/target?url=${encodeURIComponent(pageUrl())}`).then((t) => { target = t.target; renderToolbar(); }).catch(() => {});
      shapes = r.shapes || [];
      notes = r.notes || [];
      totals = r.totals || totals;
      if (totals.open > 0) phase = "sent";
      else if (totals.batches > 0 && totals.unsent === 0) phase = "done";
      renderInk(); renderPins(); renderToolbar();
      reopenDraft();
    } catch { setLink("off"); }
  }
  function connectSse() {
    setLink("connecting");
    return pollEvents();
  }
  // Binding transport: a long poll (the server holds each call up to 25 s) instead of an EventSource.
  async function pollEvents() {
    let since = -1;
    for (;;) {
      try {
        const r = await req("GET", `/poll?since=${since}`);
        setLink("on");
        since = r.seq;
        for (const m of r.events) onEvent(m);
      } catch {
        setLink("off");
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
  }
  function onEvent(m) {
    if (m.type === "progress" || m.type === "done" || m.type === "status" || m.type === "toast" || m.type === "reply") clearTimeout(quietTimer);
    switch (m.type) {
      case "hello": setLink("on"); if (m.totals) { totals = m.totals; renderToolbar(); } break;
      case "progress": {
        const n = notes.find((k) => k.n === m.n && (!m.batch || k.batch === m.batch));
        if (n) { n.status = m.status; if (m.message) n.result = m.message; if (m.message && (m.status === "done" || m.status === "skipped") && n.batch) (n.thread ||= []).push({ from: "claude", text: String(m.message) }); updatePin(n); if (popNote === n && popKind === "thread") openThread(n); }
        tick(m.status === "pending" ? `note ${m.n} is back with Claude` : m.status === "working" ? `working on note ${m.n}` : m.status === "done" ? `note ${m.n} done${m.message ? " · " + m.message : ""}` : `note ${m.n} skipped${m.message ? " · " + m.message : ""}`);
        if (m.status === "done") { const d = pinsLayer.querySelector(`.pin[data-id="${n ? n.id : ""}"] .dot`); if (d) d.classList.add("wiggle"); }
        break;
      }
      case "reply": {
        const n = notes.find((k) => k.n === m.n && k.batch === m.batch);
        if (!n) break;
        (n.thread ||= []).push({ from: "claude", text: String(m.text || "") });
        if (popNote === n && popKind === "thread") openThread(n);
        else if (!popNote && !draft && !drag) openThread(n);
        else { n.unread = true; updatePin(n); toast(`Claude replied on note ${n.n}. Tap it to answer.`); }
        break;
      }
      case "status": tick(m.text, true); break;
      case "toast": toast(m.text); break;
      case "sent": if (!draft && !popNote && !drag) hydrate(); break; // another tab sent; don't clobber work in progress
      case "done":
        for (const n of notes) if (n.batch && (!m.batch || n.batch === m.batch) && (n.status === "pending" || n.status === "working")) { n.status = "done"; updatePin(n); }
        renderToolbar();
        // Another batch may still be open: ask the server instead of assuming all done.
        req("GET", `/state?url=${encodeURIComponent(pageUrl())}`).then((r) => { totals = r.totals || totals; phase = totals.open > 0 ? "sent" : "done"; renderToolbar(); }).catch(() => {});
        if (!m.quiet) { toast(m.summary ? `Done. ${m.summary}` : "Done.", "ok"); wigglePins(70); }
        break;
      case "clear":
        if (Array.isArray(m.urls) && !m.urls.includes(pageUrl())) { hydrate(); break; } // a remote device cleared its own pages only
        shapes = []; notes = []; selected = null; phase = "idle"; undo.length = 0; redo.length = 0;
        totals = { notes: 0, shapes: 0, pages: 0, unsent: 0, open: 0, batches: 0 };
        closePopover(); renderInk(); renderPins(); renderToolbar();
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Public hooks for the server
  // ---------------------------------------------------------------------------
  api.capture = (on) => { if (!host) return; host.classList.toggle("capturing", !!on); if (on) { selected = null; renderSelection(); } };

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, { once: true });
  else mount();
})();
