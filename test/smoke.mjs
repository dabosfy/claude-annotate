// Smoke test: no browser. Starts the server over stdio the way Claude Code does,
// checks the channel capability, the tool list, the HTTP bridge and the cleanup.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const f of ["server/index.mjs", "server/overlay.js", "scripts/ticker.mjs"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(root, f)], { encoding: "utf8" });
  assert.equal(r.status, 0, `${f} does not parse:\n${r.stderr}`);
}
console.log("✓ syntax");

// The hook must exit 0 and stay silent with nothing to talk to.
const hook = spawnSync(process.execPath, [path.join(root, "scripts/ticker.mjs")], { input: JSON.stringify({ tool_name: "Edit", cwd: root, tool_input: { file_path: path.join(root, "x.ts") } }), encoding: "utf8" });
assert.equal(hook.status, 0, "hook exit code");
assert.equal(hook.stdout + hook.stderr, "", "hook must be silent");
console.log("✓ hook is silent without a session");

const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "server/index.mjs")], stderr: "pipe" });
const client = new Client({ name: "smoke", version: "0.0.0" }, { capabilities: {} });
let stderr = "";
await client.connect(transport);
transport.stderr.on("data", (d) => (stderr += d));

const caps = client.getServerCapabilities();
assert.ok(caps.experimental && caps.experimental["claude/channel"], "declares claude/channel");
assert.ok(caps.tools, "declares tools");
assert.match(client.getInstructions() || "", /annotate_progress/, "instructions mention the protocol");
console.log("✓ channel capability + instructions");

const names = (await client.listTools()).tools.map((t) => t.name).sort();
assert.deepEqual(names, ["annotate_clear", "annotate_close", "annotate_done", "annotate_listen", "annotate_open", "annotate_progress", "annotate_pull", "annotate_remote", "annotate_reply", "annotate_screenshot", "annotate_wait"]);
console.log("✓ 11 tools, no debug tool without ANNOTATE_DEBUG");

const pull = await client.callTool({ name: "annotate_pull", arguments: {} });
assert.match(pull.content[0].text, /"status": "empty"/);
await assert.rejects(client.callTool({ name: "annotate_open", arguments: { url: "ftp://nope" } }), /http/, "rejects non-http urls");
await assert.rejects(client.callTool({ name: "annotate_open", arguments: { url: "file:///etc/passwd" } }), /http:\/\/ or https:\/\//, "rejects non-web urls");
const waited = await client.callTool({ name: "annotate_wait", arguments: { timeout_s: 5 } });
assert.match(waited.content[0].text, /"status": "closed"/, "wait reports closed when no browser is open");
console.log("✓ pull is empty, bad and non-web urls rejected, wait says closed");

// Session file for the hook, keyed by the parent pid (this process).
const sessions = path.join(os.homedir(), ".cache", "claude-annotate", "sessions");
const sessionFile = path.join(sessions, `${process.pid}.json`);
for (let i = 0; i < 50 && !fs.existsSync(sessionFile); i++) await sleep(100);
assert.ok(fs.existsSync(sessionFile), "session file written");
const { endpoint, token } = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
const TOKEN_HINT = token;
assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);

const unauth = await fetch(`${endpoint}/state?url=x`);
assert.equal(unauth.status, 403, "bridge needs the token");
const viaQuery = await fetch(`${endpoint}/state?url=x&t=${token}`);
assert.equal(viaQuery.status, 403, "query token only works for /events");
const H = { "Content-Type": "application/json", "X-Annot-Token": token };
assert.equal((await fetch(`${endpoint}/copy`, { method: "POST", body: "{}" })).status, 403, "copy needs the token");
assert.equal((await fetch(`${endpoint}/copy`, { method: "POST", headers: H, body: "{}" })).status, 400, "copy needs a url");
const url = "http://localhost:1/";
const put = await (await fetch(`${endpoint}/state`, { method: "PUT", headers: H, body: JSON.stringify({ url, shapes: [{ id: "s", type: "rect", color: "pink", x: 1, y: 1, w: 10, h: 10 }], notes: [{ id: "n", n: 1, x: 2, y: 2, color: "pink", text: "hi" }] }) })).json();
assert.deepEqual(put.totals, { notes: 1, shapes: 1, pages: 1, unsent: 2, open: 0, batches: 0 });
const next = await (await fetch(`${endpoint}/note/next`, { method: "POST", headers: H })).json();
assert.equal(next.n, 2, "note numbering continues after the highest stored note");
const got = await (await fetch(`${endpoint}/state?url=${encodeURIComponent(url)}`, { headers: H })).json();
assert.equal(got.notes[0].text, "hi");
assert.equal(got.mode, "channel");
const prog = await client.callTool({ name: "annotate_progress", arguments: { note: 1, status: "working" } });
assert.match(prog.content[0].text, /No open batch/, "progress only touches notes that were sent");
const after = await (await fetch(`${endpoint}/state?url=${encodeURIComponent(url)}`, { headers: H })).json();
assert.equal(after.notes[0].status, "draft", "an unsent note stays a draft");
assert.equal((await fetch(`${endpoint}/state?url=x`, { headers: { ...H, Origin: "https://evil.example" } })).status, 403, "web pages can't call the bridge");
assert.equal((await fetch(`${endpoint}/state`, { method: "PUT", headers: H, body: JSON.stringify({ url: "file:///etc/passwd", shapes: [], notes: [] }) })).status, 400, "only http(s) pages");
assert.equal((await fetch(`${endpoint}/copy`, { method: "POST", headers: H, body: JSON.stringify({ url: "file:///etc/passwd" }) })).status, 400, "copy renders http(s) only");
const xss = await (await fetch(`${endpoint}/state`, { method: "PUT", headers: H, body: JSON.stringify({ url: "http://localhost:2/", shapes: [{ id: "<x>", type: "rect", color: "red\"><img>", x: "1<img>", y: 1, w: 1, h: 1 }], notes: [{ id: "a", n: "1<img src=x>", text: "t" }] }) })).json();
const clean = await (await fetch(`${endpoint}/state?url=${encodeURIComponent("http://localhost:2/")}`, { headers: H })).json();
assert.ok(xss.ok && clean.notes.length === 0 && clean.shapes[0].color === "pink" && clean.shapes[0].x === 0 && /^[A-Za-z0-9_-]+$/.test(clean.shapes[0].id), "marks and notes are validated");
console.log("✓ bridge: token gate, no browsers, http(s) only, validation, state round trip, note numbering, progress");

// Session registry and pairing.
assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600, "session file is private");
const reg = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
assert.ok(reg.id && reg.name && reg.cwd, "registry has id, name, cwd");
const sess = await (await fetch(`${endpoint}/sessions`, { headers: H })).json();
assert.ok(sess.sessions.some((x) => x.id === reg.id && x.self), "lists itself");
assert.ok(sess.sessions.every((x) => !("token" in x) && !("endpoint" in x)), "no tokens or endpoints to the page");
assert.equal((await fetch(`${endpoint}/target`, { method: "PUT", headers: H, body: JSON.stringify({ url, target: "nope" }) })).status, 404, "unknown target rejected");
const tg = await (await fetch(`${endpoint}/target?url=${encodeURIComponent(url)}`, { headers: H })).json();
assert.equal(tg.target.id, reg.id, "default target is this session");
const lst = await client.callTool({ name: "annotate_listen", arguments: { name: "smoke-listener", delivery: "poll" } });
assert.match(lst.content[0].text, /smoke-listener/);
assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).name, "smoke-listener", "listen renames in the registry");
const dl = await (await fetch(`${endpoint}/deliver`, { method: "POST", headers: H, body: JSON.stringify({ from: "peer0001", fromName: "other", batch: { id: 7, notes: 1, pages: 1, noteNums: [42], content: "Browser annotations · batch 7 · 1 page\nannotate_progress(note, working, batch 7)" } }) })).json();
assert.ok(dl.ok && dl.batch, "accepts a batch from another session");
const pulled = await client.callTool({ name: "annotate_pull", arguments: {} });
assert.match(pulled.content[0].text, /From a page in session "other"/, "relayed batch says where it came from");
assert.ok(!/batch 7/.test(pulled.content[0].text) && new RegExp(`batch ${dl.batch}`).test(pulled.content[0].text), "relayed batch is renumbered for this session");
const relayFail = await client.callTool({ name: "annotate_progress", arguments: { note: 42, status: "done" } });
assert.match(relayFail.content[0].text, /didn't answer/, "a failed relay is reported, not swallowed");
assert.equal((await fetch(`${endpoint}/relay`, { method: "POST", headers: H, body: JSON.stringify({ from: "peer0001", batch: 999, event: { type: "done" } }) })).status, 404, "relay for an unknown batch rejected");
console.log("✓ registry is private, sessions list, target, listen, deliver, relay guard");

// Remote gateway: off without ANNOTATE_REMOTE_URL; tested on a second server that has one.
await assert.rejects(client.callTool({ name: "annotate_remote", arguments: {} }), /ANNOTATE_REMOTE_URL/, "remote needs a remote url");
{
  const port = 47000 + Math.floor(Math.random() * 900);
  // Through a shell that stays around, so this server has its own parent and session file.
  const t2 = new StdioClientTransport({ command: "/bin/sh", args: ["-c", `"${process.execPath}" "${path.join(root, "server/index.mjs")}"; :`], env: { ...process.env, ANNOTATE_REMOTE_URL: `http://127.0.0.1:${port}`, ANNOTATE_REMOTE_PORT: String(port) }, stderr: "pipe" });
  const c2 = new Client({ name: "smoke2", version: "0.0.0" }, { capabilities: {} });
  await c2.connect(t2);
  const pair = JSON.parse((await c2.callTool({ name: "annotate_remote", arguments: {} })).content[0].text);
  assert.match(pair.code, /^\d{6}$/, "six-digit code");
  const base = `http://127.0.0.1:${port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", ...h }, body: JSON.stringify(b) });
  assert.equal((await fetch(`${base}/r/`)).status, 200, "pairing page");
  const wrong = pair.code === "000000" ? "000001" : "000000";
  assert.equal((await post("/r/pair", { code: wrong })).status, 403, "wrong code rejected");
  for (let i = 0; i < 4; i++) await post("/r/pair", { code: wrong });
  assert.equal((await post("/r/pair", { code: pair.code })).status, 429, "five wrong codes lock that client out");
  const pair2 = JSON.parse((await c2.callTool({ name: "annotate_phone", arguments: {} })).content[0].text); // old name still works
  const okRes = await post("/r/pair", { code: pair2.code }, { "X-Forwarded-For": "100.64.0.9" });
  const ok = await okRes.json();
  assert.ok(ok.ok && /^javascript:/.test(ok.bookmarklet), "pairs and returns a bookmarklet");
  assert.ok(!/[0-9a-f]{40}/.test(ok.bookmarklet), "the bookmarklet carries no token");
  assert.equal((await post("/r/pair", { code: pair2.code }, { "X-Forwarded-For": "100.64.0.9" })).status, 403, "code is single-use");
  const cookie = okRes.headers.get("set-cookie") || "";
  assert.match(cookie, /HttpOnly/i, "device cookie is HttpOnly");
  assert.match(cookie, /SameSite=Strict/i, "device cookie is SameSite=Strict");
  const C = cookie.split(";")[0];
  const draw = await (await fetch(`${base}/r/draw.js`)).text();
  assert.ok(!draw.includes(C.split("=")[1]) && !draw.includes(TOKEN_HINT), "drawing page carries no token");
  assert.equal((await fetch(`${base}/r/pair`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "100.64.0.10" }, body: "{" })).status, 400, "bad json is a 400");
  const RH = { Cookie: C, "X-Annot-Remote": "1" };
  assert.equal((await fetch(`${base}/r/api/state?url=x`)).status, 403, "api needs the device");
  assert.equal((await fetch(`${base}/r/api/state?url=x`, { headers: { Cookie: C } })).status, 403, "cookie alone is not enough (CSRF header)");
  assert.equal((await fetch(`${base}/r/api/state?url=x`, { headers: RH })).status, 200, "device works");
  assert.equal((await fetch(`${base}/r/api/state?url=x`, { headers: { ...RH, Origin: "https://evil.example" } })).status, 403, "foreign origin refused");
  const rebound = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port, path: "/r/api/state?url=x", headers: { ...RH, Host: "evil.example" } }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject));
  assert.equal(rebound, 403, "foreign Host refused (rebinding)");
  assert.equal((await post("/r/api/deliver", { from: "x", batch: { content: "x" } }, RH)).status, 404, "peer routes closed to devices");
  assert.equal((await fetch(`${base}/r/api/shot?u=${encodeURIComponent("http://127.0.0.1:1/")}&w=400&h=800`, { headers: RH })).status, 502, "remote renders refuse this machine");
  assert.equal((await fetch(`${base}/r/api/shot?u=${encodeURIComponent("file:///etc/passwd")}`, { headers: RH })).status, 400, "remote renders http(s) only");
  for (const h of ["[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::127.0.0.1]", "[::ffff:a9fe:a9fe]", "[64:ff9b::7f00:1]", "100.100.1.1", "0.0.0.0"]) {
    assert.equal((await fetch(`${base}/r/api/shot?u=${encodeURIComponent(`http://${h}:1/`)}&w=400&h=800`, { headers: RH })).status, 502, `remote renders refuse ${h}`);
  }
  await c2.callTool({ name: "annotate_remote", arguments: { action: "revoke" } });
  await assert.rejects(fetch(`${base}/r/api/state?url=x`, { headers: RH }), "revoke closes the gateway");
  await c2.close();
}
{
  // address classification used by the remote egress proxy
  const src = fs.readFileSync(path.join(root, "server/index.mjs"), "utf8");
  const a = src.indexOf("const BLOCKED = "), b = src.indexOf("// Origins a remote page may still load");
  const net = await import("node:net");
  const privateIp = new Function("net", `${src.slice(a, b)}; return privateIp;`)(net.default);
  for (const ip of ["8.8.8.8", "93.184.215.14", "1.1.1.1", "2606:4700::1111"]) assert.equal(privateIp(ip), false, `${ip} is public`);
  for (const ip of ["127.0.0.1", "10.1.2.3", "100.64.0.1", "169.254.169.254", "192.168.1.1", "::1", "::ffff:7f00:1", "::ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "::ffff:0:7f00:1", "::ffff:0:127.0.0.1", "0:0:0:0:ffff:0:7f00:1", "::ffff:7f00:0001", "::7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "fd7a:115c:a1e0::1", "fe80::1%eth0"]) assert.equal(privateIp(ip), true, `${ip} is blocked`);
}
console.log("✓ remote gateway: pairing, one-time code, HttpOnly device cookie, token-free bookmarklet, CSRF/origin/host checks, no local renders, revoke");

// The hook finds the session by parent pid and posts a status line: watch it arrive on the SSE stream.
const events = await fetch(`${endpoint}/events?t=${token}`);
const reader = events.body.getReader();
const dec = new TextDecoder();
const hook2 = spawnSync(process.execPath, [path.join(root, "scripts/ticker.mjs")], { input: JSON.stringify({ tool_name: "Write", cwd: root, tool_input: { file_path: path.join(root, "src/x.ts") } }), encoding: "utf8" });
assert.equal(hook2.status, 0);
let seen = "";
for (let i = 0; i < 20 && !/wrote src\/x\.ts/.test(seen); i++) {
  const { value, done } = await Promise.race([reader.read(), sleep(200).then(() => ({ value: null, done: false }))]);
  if (done) break;
  if (value) seen += dec.decode(value);
}
assert.match(seen, /wrote src\/x\.ts/, `hook status reached the page stream:\n${seen}`);
await reader.cancel().catch(() => {});
console.log("✓ hook reaches the bridge and the page");

await client.close();
for (let i = 0; i < 50 && fs.existsSync(sessionFile); i++) await sleep(100);
assert.ok(!fs.existsSync(sessionFile), "session file removed on shutdown");
assert.doesNotMatch(stderr, /error/i, `server stderr clean:\n${stderr}`);
console.log("✓ clean shutdown");
console.log("all good");
