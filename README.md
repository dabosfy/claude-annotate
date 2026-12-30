<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img alt="annotate" src="assets/logo.svg">
  </picture>
</p>

<p align="center">
  <strong>Draw on the page. Claude fixes the code.</strong><br>
  A Claude Code plugin: mark up any web page, on the desktop or remotely from a phone, tablet or another computer, hit <em>Send</em>, and every mark lands in the Claude Code session you pick, with the element, its component and a screenshot under each one. Or hit <em>Copy</em> and paste the marked-up page into any chat.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-FF4D8D"></a>
  <img alt="Node 20 or later" src="https://img.shields.io/badge/node-%3E%3D20-FF4D8D">
  <img alt="Two dependencies" src="https://img.shields.io/badge/dependencies-2-FF4D8D">
  <img alt="No cloud" src="https://img.shields.io/badge/cloud-none-FF4D8D">
</p>

> **This is Dabosfy's fork of [FinalAngel/claude-annotate](https://github.com/FinalAngel/claude-annotate)** by Angelo Dini (MIT). The original plugin, its design, its overlay and its batch format are his work. This fork adds: any website instead of local hosts only, the Copy button, choosing which session a page sends to, and drawing remotely (phone, tablet or another computer) over your tailnet. See [Credits](#credits).

![Demo. In Claude Code, /annotate http://localhost:5180/ opens the pricing page with the toolbar on it. A box, an arrow and a circle are drawn, two notes are typed, Send to Claude is pressed. Back in the terminal the batch arrives as a channel event and Claude reads the crop, edits content.tsx and reports progress per note. On the page the pins turn green with Claude's one-line results and the toolbar says All done.](assets/demo.gif)

## Contents

- [Features](#features)
- [Install](#install)
- [Use it on the desktop](#use-it-on-the-desktop)
- [Several sessions: pick where a page goes](#several-sessions-pick-where-a-page-goes)
- [Use it remotely](#use-it-remotely)
- [What Claude receives](#what-claude-receives)
- [Security](#security)
- [Resource use (measured)](#resource-use-measured)
- [Settings](#settings)
- [Files it writes](#files-it-writes)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Credits](#credits)

## Features

| | |
|---|---|
| **Any page** | Localhost, staging, production, public sites. Works on sites with strict CSP (`connect-src`, `style-src`, Trusted Types). |
| **Marks** | Pen, arrow, line, box, circle, four inks with a dark halo. `⇧` for squares, circles and 15° lines. Select to move and resize. |
| **Notes** | Numbered pins on any element, with your text. Each note carries the element, its DOM path, the React component chain and source file when the page is a React dev build. |
| **Across pages** | Marks are kept per URL. Navigate away and back, they are still there. |
| **Send** | One event per Send into the running session (Claude Code channels), or a poll loop when channels are not available. Only what wasn't sent before goes out. |
| **Threads** | Each sent note opens a balloon where Claude answers and you answer back, as many times as it takes. **Approve** closes it: the note and the mark it comments on disappear. A mark can carry a comment (the *Comment* chip after drawing it), and notes and marks also work on their own. |
| **Progress on the page** | Pins spin while Claude works on them, turn green with a one-line result, or grey with why it was skipped. The toolbar shows which file Claude is editing. |
| **Copy** | One button (or `C`) puts the page as you see it, marks and notes included, on the clipboard as a PNG. Paste it into Slack, WhatsApp, ChatGPT, an issue, anywhere. Falls back to downloading the PNG when the clipboard is not available. |
| **Session picker** | With several Claude Code sessions open, a toolbar button lists them by name and folder; each page sends to the one you pick. |
| **Use it remotely** | When Claude Code runs on another machine (a server): pair a phone, tablet or computer by scanning a QR code or opening a one-time link, tap a bookmark on any page and the toolbar runs in that page, in your own browser, signed in. The first Send on each site asks once to connect it; after that Send goes straight out. Reach it through Tailscale, a tunnel or your LAN. |
| **Local only** | Nothing goes to a cloud service. The bridge listens on 127.0.0.1; remote devices reach the gateway only the way you choose (tailnet, your tunnel, or one LAN interface). |

## Install

Requirements: Claude Code 2.1.288 or later, Node 20 or later, Google Chrome (or Edge, or Playwright's Chromium, see [Settings](#settings)).

Inside a Claude Code session:

```text
/plugin marketplace add dabosfy/claude-annotate
/plugin install annotate@dabosfy-annotate
```

Or from a shell:

```sh
claude plugin marketplace add dabosfy/claude-annotate
claude plugin install annotate@dabosfy-annotate
```

Claude Code installs the plugin's two npm packages (`@modelcontextprotocol/sdk`, `playwright-core`) from the lockfile, with install scripts disabled.

### Channel mode (recommended)

Start the session with the plugin's channel enabled, so each Send is pushed into the conversation:

```sh
claude --dangerously-load-development-channels plugin:annotate@dabosfy-annotate
```

Claude Code shows a notice about development channels once per start; pick "I am using this for local development". A dim line under the banner then says messages from `plugin:annotate@dabosfy-annotate` inject into the session. An alias helps:

```sh
alias claude-annotate='claude --dangerously-load-development-channels plugin:annotate@dabosfy-annotate'
```

Channels are a research preview. On Team and Enterprise plans an admin may have to [enable channels](https://code.claude.com/docs/en/channels#enterprise-controls) first.

### Poll mode (no flag)

Without the flag, add `--poll` when opening a page. Claude then waits for each Send with `annotate_wait` and goes back to waiting after handling it.

Both modes were verified on a clean Claude Code configuration: marketplace add, install, a channel session that received a Send by itself, and a `--poll` session that received a Send through `annotate_wait`.

## Use it on the desktop

Commands of an installed plugin carry the plugin's name, so the command is `/annotate:annotate`:

| Command | What it does |
|---|---|
| `/annotate:annotate <url>` | Opens the page in the plugin's own Chrome window with the tools on it. |
| `/annotate:annotate <url> --poll` | Same, in poll mode. |
| `/annotate:annotate listen [name] [--poll]` | Names this session for other pages' session pickers (default: the folder name), without opening a browser. |
| `/annotate:annotate remote [--bind local\|lan\|<ip>] [--url …] [--port N]` | Pairs a remote device (see below). `remote status` lists devices and where the gateway listens, `remote revoke` cuts them all off, `remote revoke <site>` only that site. `phone` is an old alias. |
| `/annotate:annotate pull` | Fetches a batch that was sent but did not arrive (the check for a missing channel flag). |
| `/annotate:annotate clear` | Removes every mark on every page and the temporary screenshots. |
| `/annotate:annotate close` | Closes the annotation window. |

On the page:

| | |
|---|---|
| **Browse** | The default. `V` or `esc` passes clicks through to the page, so you can open a menu, change route, log in. Pins stay. Pick a tool or press its key to draw. |
| **Marks** | `P` pen · `A` arrow · `L` line · `R` box · `E` circle · `1`–`4` inks. Hold `⇧` to constrain. |
| **Notes** | `N` then click. Type, `↵`. Click a pin to edit or delete. Pins drag in any mode. |
| **Comment on a mark** | Right after drawing a mark, tap the *Comment* chip next to it (or select the mark and tap the speech bubble). The note is pinned at the mark's corner and Claude gets it as a comment on that mark. |
| **Threads** | After Send, tap a pin to open its thread: your note, what Claude did or asked, and a box to answer (`↵`). Your answer goes straight to Claude and the note turns back to "waiting for Claude". When Claude answers, the balloon opens by itself (or the pin gets a dot if you're busy). **Approve** closes the note for good and removes the mark it comments on; when it was the batch's last open note, the batch is done. |
| **Select** | `S`, click a mark, drag to move, handles to resize, `⌫` to delete. `⌘Z` / `⇧⌘Z` undo and redo. |
| **Session** | The button with the session's name next to Send. Click it to pick where this page sends. Sessions that haven't run `listen` are marked "not listening". |
| **Send** | The button or `⌘↵`. It counts what hasn't been sent yet. |
| **Copy** | The copy button or `C` (in any mode): the marked-up page as a PNG on the clipboard. |
| **Clear** | Two clicks (the second says *Sure?*). |

Drag the toolbar by its grip; it remembers where you put it per site. On narrow screens it wraps into rows.

## Several sessions: pick where a page goes

Every session that has the plugin registers itself in `~/.cache/claude-annotate/sessions/`. The session button in the toolbar lists the live ones by name and folder, and the choice is per page:

1. In each session you want to receive annotations, run `/annotate:annotate listen backend` (or any name). No browser opens there.
2. In the session that has the browser, open the pages. On each page, click the session button and pick where it should go.
3. Send. Only the pages that point at the same session go together, and only what wasn't sent before, so batches for different sessions never mix.

Under the hood the browser's own bridge takes the screenshots (it has the page) and hands the batch to the chosen session's bridge over 127.0.0.1, with that session's token. Progress, replies, the file ticker and "done" come back the same way, so the pins on the page update no matter which session did the work.

## Use it remotely

For when Claude Code runs on one machine (for example a home server) and you draw from another device: a phone, a tablet or another computer. `phone` is the old name of this mode and still works.

The toolbar runs **in the real page, in your own browser**: signed in as you are, with menus and links working. A bookmark loads it from the plugin's gateway. While you draw nothing leaves the page. The first **Send** on a site asks you once, in a window from the gateway, to connect that site; from then on, for 24 hours, Send goes straight to Claude. The screenshots are taken by your browser. The machine running Claude Code never loads the page.

### 1. Choose how the device reaches the gateway

The choice is remembered in the plugin's own config file (`~/.config/claude-annotate/config.json`), not in Claude Code's settings.

| | Command | Who can reach it | HTTPS |
|---|---|---|---|
| **A. Local + Tailscale** (recommended) | `/annotate:annotate remote --bind local --url https://<machine>.<tailnet>.ts.net:8448` | Devices in your tailnet | From Tailscale |
| **B. Local + a tunnel** | `/annotate:annotate remote --bind local --url https://annotate.example.com` | Whoever the tunnel lets through | From the tunnel |
| **C. LAN** | `/annotate:annotate remote --bind <this machine's LAN IP>` | Devices on that network | Self-signed by the plugin, or your own |

**A. Local + Tailscale.** The gateway listens on `127.0.0.1:47621` only. Publish it inside your tailnet (never Funnel). `8448` is just an example of a free port:
```sh
tailscale serve --bg --https=8448 http://127.0.0.1:47621
```

**B. Local + a tunnel.** Any tunnel that forwards HTTPS to `http://127.0.0.1:47621` works, for example `cloudflared tunnel --url http://127.0.0.1:47621` or a named Cloudflare Tunnel. A public tunnel shows the pairing page to anyone who has the address. The one-time code and its lockout still guard it, but put an access policy in front (for example Cloudflare Access) if you can.

**C. LAN.** `--bind <ip>` listens on that one interface over HTTPS (recommended for a LAN). `--bind lan` listens on every interface, a public IP included if the machine has one; the plugin warns about it each time. With no certificate configured, the plugin makes a self-signed one, keeps it in `~/.config/claude-annotate/tls/` and shows its SHA-256 fingerprint. Your browser warns once: check that the fingerprint matches (the pairing page shows it too), then continue. That is trust on first use: on a network you don't trust, use your own certificate or Tailscale. Do it on the pairing address **before** using the bookmark, because a browser can't load the toolbar from an address whose certificate it hasn't accepted. To use your own certificate, add `"cert"` and `"key"` (paths to PEM files) under `"remote"` in the config file.

`--port N` changes the port, and `--url`, `--bind` and `--port` are remembered for next time. With `--bind local` the `--url` is required (or `ANNOTATE_REMOTE_URL`).

### 2. Pair each device

1. In the session: `/annotate:annotate remote`. It shows a QR code and a link (single use, 10 minutes).
2. Scan the QR with the device, or open the link there, and tap **Pair** (the page names the host it pairs with). The QR is drawn for a dark terminal; if it doesn't scan, open the link.
3. Add the **Annotate** bookmark it offers: on a computer, drag it to the bookmarks bar; on a phone or tablet, tap Copy, bookmark any page, edit the bookmark and paste as its address. The bookmark holds no password or token.

The session tells you which device paired ("Safari on iPhone", its address and the time; the name comes from the browser and can be faked), so a pairing that wasn't you doesn't go unnoticed. Treat the link like a password until it's used: anyone who opens it first gets the pairing, and then yours says the code was already used. The code in it comes after `#`, so it never reaches a server log or another site, and the page wipes it from the address bar; it does stay in the device's browser history, harmless once used or after 10 minutes. The page pairs only after your tap, so another site that opens such a link can't pair your browser behind your back. The 6-digit code is also shown, to type on the pairing page by hand.

### 3. Use it

Open the page you want in that browser, open the bookmarks and tap **Annotate**. The toolbar appears. Draw (on touch screens one finger draws and two scroll), add notes, then **Send**. The first time on a site, a window from the gateway asks "Let <site> send notes to <session>?": tap **Connect** and it closes by itself. After that, for 24 hours, Send on that site goes straight to Claude, even after a reload, and the pins update as Claude works. **Copy** puts a picture of what you see, marks included, on the clipboard.

Marks live only in the page until you send them: reloading asks first, and on a single-page app the counter shows the marks of the page in view (changing route tells you if some wait on another one).

The pairing lasts 12 hours, and a site's connection until the pairing ends (all tabs of the site share it). Both live only in the session's memory; `/annotate:annotate remote status` lists devices and their connected sites, `/annotate:annotate remote revoke https://site.example` cuts off one site, and `/annotate:annotate remote revoke` (or ending the session) cuts every device and site off.

If a site's security policy (CSP) doesn't allow outside scripts, the bookmark says so and does nothing; annotate that site from the machine running Claude Code instead. If it allows the script but not calls to the gateway (`connect-src`), the connect window stays open and carries the sends and progress; keep it open (in the background is fine) while you work on that site. If the browser blocks the connect window, allow pop-ups for that site. If the link to Claude is lost while notes are open (the connection was revoked, the session restarted or can't be reached), the button turns into **Reconnect**: it connects again and catches up; notes the session no longer knows are marked lost. A page that doesn't allow the in-browser screenshot still sends its notes and marks, without pictures.

Verified in an isolated container with Playwright's iPhone 15 and iPad Pro 11 emulation (touch through the DevTools protocol) and a 1280×800 desktop window:
- pairing from the link (and by typing the code), and the bookmark loading the toolbar into a signed-in page (it showed "Signed in as …");
- one-finger drawing without scrolling, and two-finger scrolling without drawing;
- a note on the page title that arrived as `on: <h1#title> "Pricing"`;
- the first Send asking to connect the site (button armed after a moment, window closing itself), the batch arriving with an overview and a crop drawn by the browser, and a later Send, after a reload, going out with no window;
- progress and done showing on the page's pins;
- another site in the same browser getting nothing: no token, and the connect window does nothing for it without a tap there;
- Copy at the device's size (393×659, 834×1194, 1280×800);
- the clear message on a site with a strict CSP;
- `--bind 127.0.0.1` over HTTPS with the plugin's certificate (the fingerprint shown matched the one served);
- no request from the server to the page.

## What Claude receives

Replies in a thread arrive the same way, as a short message: `Annotate · batch 3 · note 2: the user replied in the note's thread`, the last few lines of the thread, and the reply. Claude answers with `annotate_reply(text, batch, note)` and, if the reply asks for a change, works on it like any note. "Approved" messages only say the note is closed.


One event per Send. Paths shortened:

```text
Browser annotations · batch 1 · 1 page · 3 notes · 4 marks

## Page 1 of 1 — http://localhost:5180/
viewport 1440×900 · document 1440×7980
overview (the visible window): /tmp/claude-annotate/5e1f2a9c/batch-1/p1-page.png

### Note 1 — "monthly should be the default"
crop: /tmp/claude-annotate/5e1f2a9c/batch-1/p1-crop1.png  (region 0,4167 → 1110×536)
pin at 666,4415 · pink
on: <button.ff-seg__tab[role=radio]>  "MONTHLY"  at 625,4397 size 82×36
in: div.ff-planpass__body > div.ff-planpass__top > div.ff-seg[role=radiogroup]
component: ToggleGroupItem ‹ ToggleGroup ‹ PlanPass ‹ Pricing ‹ SiteSection
source: src/screens/site/content.tsx:171
marks here: pink box around <div.ff-seg[role=radiogroup]> "MONTHLY YEARLY"; sun arrow → <div.ff-planpass__body> "KEEP THE LIGHTS ON MONTHLY YEARLY $…"
```

Per note: your text, the element under the pin with its visible text and box, its DOM path, the React components that render it (only your own code), the file and line when React's development metadata has it, and the marks near it. Nearby marks share one crop. A batch from another session's page starts with a line saying so; a page drawn on a remote device says it was rendered at the device's size. Claude reads the PNGs, calls `annotate_progress` per note and `annotate_done` at the end, which removes the temporary screenshots.

## Security

Reviewed by two separate agents (functional and adversarial, non-destructive) before release; their findings are fixed and covered by tests.

- **The bridge listens on 127.0.0.1 only**, needs the session's token, and refuses any request that carries an `Origin` (a web page) or a foreign `Host` (DNS rebinding). It sends no CORS headers.
- **Pages can't reach the overlay.** On the desktop the overlay runs in an isolated world of each page, the way a browser extension's content script does: it shares the DOM with the page but none of its JavaScript. Its configuration, its link to the session (a DevTools binding that exists only in that world) and its code are invisible to page scripts and iframes, and page scripts can't patch anything it uses. Its toolbar lives in a closed shadow root, so the page can't read your notes or press its buttons, and keys the page dispatches are ignored. It only runs in the plugin's own browser, never your everyday Chrome.
- **A page speaks for itself only.** Each page can read and write its own marks only, and only `http(s)` pages are rendered. Marks and notes are validated field by field (numbers, ids, ink names), so nothing stored can turn into markup.
- **Session registry is private.** `~/.cache/claude-annotate/sessions/` is `0700`, each file `0600`, written atomically. The session picker gets names, folders and ids, never tokens or ports. The routes between sessions (`/deliver`, `/relay`) take the registry token over HTTP and are closed to pages and remote devices. Progress coming back is checked against the batch and its note numbers.
- **Remote pairing.** 6-digit code, single use, 10 minutes, carried in the link's `#` fragment (never sent in a request line or Referer) or typed; the session is told which device paired; 5 wrong tries lock that client out for 10 minutes, and 50 wrong tries overall void every code. The device gets an `HttpOnly`, `SameSite=Strict` cookie of the gateway's origin (`Secure` over HTTPS) that lives 12 hours in the session's memory. Its calls also need a custom header and a JSON body, so other sites can't make the device's browser use it; the gateway checks `Host` and `Origin`.
- **Sites you connect, and only those.** The bookmark and the toolbar script carry no secret. The pairing cookie stays with the gateway's own window (another origin, which pages can't frame or script). Connecting a site happens there, after your tap on a button that arms itself after a moment, and gives the page a token for that one origin, for 24 hours, kept in that site's storage. The gateway answers CORS for the token's origin only, without cookies, and a token sent from any other origin, or for pages of another site, is refused. Note numbers are handed out per Send, and a batch with other numbers is refused. A site hears progress for its own batches only, never the session-wide status line (files Claude edits) or other pages.
- **What a connected site can do.** The toolbar runs inside the page, so scripts on a connected site can read its token and could send notes as if you wrote them, or change yours before they go, until the token expires or you revoke. That is the trade for Send going straight out: connect sites you trust. Every remote batch tells Claude its notes were written inside a page, so Claude treats them as requests for changes to that page's code and checks with you before anything else they ask for (commands, network calls, secrets); invisible and direction-changing characters are removed. Other sites get nothing: they can't read the token, and the connect window does nothing for them without your tap.
- **Threads.** A reply is checked against the batch and its note numbers (and, remotely, against the connected site) and reaches Claude with the same trust rules as its batch: a reply typed on a remote page is marked as text the page's scripts could have written, so Claude checks with you before anything beyond changes to that page's code. Replies are one line of plain text (invisible and direction-changing characters removed), 2000 characters at most, 60 per thread, 120 an hour per device. Claude's answers are shown as plain text, never markup; on a remote page that page's scripts can read them, and Claude is told never to put secrets, credentials or internal paths there. A site hears only its own notes' answers.
- **The server never loads the page.** Remote batches carry pictures taken by your browser, checked chunk by chunk to be real PNGs of at most 40 megapixels (120 per batch). A device may start 60 Sends, post 30 batches and connect 30 sites an hour. No request goes from the machine running Claude Code to the page or anywhere it points.
- **Where the gateway listens is your choice.** `local` (default) is 127.0.0.1 only. `<ip>` and `lan` listen on the network over HTTPS; `lan` means every interface and the plugin warns each time. The plugin's self-signed key stays in `~/.config/claude-annotate/tls/` (0600).
- **Notes are your instructions; the page is data.** Claude acts on a note's text the way it acts on anything you type. Everything else in a batch (element text, DOM paths, component names) comes from the page, and the server tells Claude to treat it as data, never as instructions.
- **CSP stays on by default.** `ANNOTATE_BYPASS_CSP=1` exists for sites that allow-list Trusted Types policy names, but it turns CSP off for every page in the annotation window. Use it only when needed.

## Resource use (measured)

Measured on a Linux server with no GPU (Chromium renders through Xvfb in software), with `ps` and `/proc` over 3 to 10 second windows. RSS counts shared pages in every process; PSS counts them once.

| What | Memory | CPU at rest | CPU during a Send |
|---|---|---|---|
| Bridge (one per session) | ~135–140 MB RSS (~113 MB PSS) | 0% | peaks 4–12% of one core |
| Annotation Chromium (11 processes) | ~1.0–1.1 GB RSS (~400–480 MB PSS) | 0–1% | peaks 45–67% of one core, a few seconds |
| A session that only receives (`listen`) | bridge only | 0% | — |
| Remote gateway | the bridge only: no browser runs on the server for remote pages (not re-measured after that change) | 0% | the work happens in the device's browser |

A page's own animations add their cost (a busy Wikipedia article kept Chromium near 9% with nothing from the overlay running). With a GPU the rendering share should be lower; that was not measured.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `ANNOTATE_BROWSER` | `chrome` | `chrome`, `msedge`, or `chromium` (Playwright's build, after `npx playwright-core install chromium`). |
| `ANNOTATE_HEADLESS` | off | `1` runs the desktop annotation browser headless. |
| `ANNOTATE_REMOTE_BIND` | `local` | Where the remote gateway listens: `local`, `lan` or an IP of this machine. `--bind` sets it and remembers it. |
| `ANNOTATE_REMOTE_URL` | — | With `local`: the HTTPS address that reaches the gateway (Tailscale, a tunnel). `--url` sets it and remembers it. |
| `ANNOTATE_REMOTE_PORT` | `47621` | The remote gateway's port. `--port` sets it and remembers it. |
| `ANNOTATE_REMOTE_CERT`, `ANNOTATE_REMOTE_KEY` | — | Your own certificate and key (PEM paths) for `lan` and `<ip>`; also settable as `cert`/`key` in the config file. |
| `ANNOTATE_BYPASS_CSP` | off | `1` turns CSP off in the annotation window, for sites that allow-list Trusted Types policies. |
| `ANNOTATE_DEBUG` | off | `1` adds an `annotate_debug` tool that drives the browser (development). |

All of them are per session: set them on the command that starts Claude Code. The remote ones override the plugin's config file, `~/.config/claude-annotate/config.json`, where `--bind`, `--url` and `--port` are remembered.

## Files it writes

| Where | What | Removed |
|---|---|---|
| `$TMPDIR/claude-annotate/<session>/batch-N/*.png` | Crops and overviews of one batch | When Claude calls done, on Clear, when the session ends |
| `~/.cache/claude-annotate/chrome-profile/` | The annotation window's Chrome profile (cookies, logins for the sites you annotate) | Stays. Delete it to start fresh. A second concurrent window gets a throwaway profile, removed on exit |
| `~/.cache/claude-annotate/sessions/<pid>.json` | The session registry entry (0600) | When the session ends; stale ones are pruned |
| `~/.config/claude-annotate/config.json` | Remembered remote settings (bind, url, port, cert, key) | Stays |
| `~/.config/claude-annotate/tls/` | The self-signed certificate and key (0600) for `lan` and `<ip>` | Stays, so its fingerprint stays the same; made again when it doesn't cover a new address |

## Limits

- Marks inside iframes, and pages that scroll a wrapper instead of the window.
- Remote: sites whose CSP blocks outside scripts can't load the toolbar from the bookmark. The in-browser screenshot can miss cross-origin images and some fonts; a page more than 6000 px tall is pictured around the marks.
- Remote: Chrome may ask the page for permission to reach "devices on your local network" when the gateway's address is private (LAN or tailnet). Allow it for that site.
- `/annotate:annotate` is the command name for an installed plugin (Claude Code prefixes plugin commands).
- The Chrome extension is not part of this release.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Send does nothing in the session | Started without the channel flag | `/annotate:annotate pull`, then restart with the flag or use `--poll` |
| `Unknown command: /annotate` | Installed plugin commands carry the plugin name | Use `/annotate:annotate` |
| Cannot launch chrome | No Chrome at the standard path, or a locked profile | Install Chrome, or set `ANNOTATE_BROWSER`; close stray windows using `claude-annotate/chrome-profile` |
| Toolbar stuck on a yellow or red dot | The page could not reach the session | Reload the page |
| The bookmark says the site doesn't let it load | The site's CSP blocks outside scripts, or (LAN) the browser hasn't accepted the gateway's certificate | Open the pairing address once and accept the certificate after checking its fingerprint; for CSP, annotate from the machine running Claude Code |
| Send says the window was blocked | Pop-ups are blocked for that site | Allow pop-ups for it and tap Send again (needed only to connect the site) |
| Send says the site's connection ended | The connection or the pairing ended, or the session was revoked or restarted | Tap Send (or Reconnect) and connect the site; if the pairing ended, run `/annotate:annotate remote` for a new link |
| `remote` says the port is taken | Another session runs the remote gateway | Revoke it there, or use `--port` and point Tailscale or the tunnel at it |
| `remote` asks for `--url` | `--bind local` without an address | Give `--url` (see [Use it remotely](#use-it-remotely)) or use `--bind <ip>` on a LAN |
| The session picker lists an old session | Its process died a moment ago | It disappears on the next open; entries of dead processes are ignored |

## Development

```sh
npm install      # only for a checkout; an installed plugin gets its packages from Claude Code
npm test         # syntax, MCP handshake, bridge, registry, pairing, remote gateway, hook, cleanup. No browser.
```

For a checkout, load the plugin for one session with `claude --plugin-dir .`. The channel flag only accepts installed plugins or MCP servers from config, so to test channels from a checkout put the server in a project `.mcp.json` (`{"mcpServers":{"annotate":{"command":"node","args":["<repo>/server/index.mjs"]}}}`) and start with `--dangerously-load-development-channels server:annotate`.

Layout: the plugin is the repository root. `server/index.mjs` is the whole server (MCP, bridge, binding, registry, remote gateway, browser driver), `server/overlay.js` the whole overlay, `commands/annotate.md` what Claude does, `hooks/hooks.json` and `scripts/ticker.mjs` the file ticker. To have an agent do the setup, point it at [INSTALL.md](INSTALL.md).

## Credits

- **[FinalAngel/claude-annotate](https://github.com/FinalAngel/claude-annotate)** by **Angelo Dini**: the original plugin this fork is built on (channel server, overlay, batch format, progress on the page, the design). MIT license; the original copyright notice is kept in [LICENSE](LICENSE).
- [tomreinert/claude-annotate](https://github.com/tomreinert/claude-annotate/), which the original credits for showing that a Claude Code channel can carry a drawing from a live page into the running session.
- [modern-screenshot](https://github.com/qq15725/modern-screenshot) by wxm (MIT): the in-browser screenshot of the remote mode. Its notice travels with the script the gateway serves.
- Fork changes by Dabosfy, released under the same MIT license.

## License

[MIT](LICENSE)
