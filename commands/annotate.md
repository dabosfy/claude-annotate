---
description: Open a web page (localhost or any site) with drawing and note tools; what you mark comes straight back into this session
argument-hint: <url> [--poll] | listen [name] [--poll] | remote [--bind local|lan|<ip>] [--url <https://…>] [--port N] [revoke [<site>]|status] | pull | clear | close
---

The user wants to give visual feedback on a running page. Arguments: `$ARGUMENTS`

**Keep the mechanics out of the terminal.** No talk of injecting, screenshots,
Playwright, channels or tools. Two lines at most while opening, then silence
until something arrives.

## Dispatch on the argument

- `listen [name] [--poll]` → call `annotate_listen` with that name (if given) and `delivery: "poll"` only if `--poll` was given. Say one line: pages in any annotate browser can now pick this session by that name in the toolbar. In poll mode, go on as in "Poll mode only". Batches from another session's page arrive like any other.
- `remote` (old name `phone`, same thing) → call `annotate_remote` (action pair), passing `bind`, `url` and `port` if given. It is for drawing from another device (phone, tablet or another computer) when this session runs on a different machine; the choice of bind/url/port is remembered. Show the result's `qr` exactly as it is, character for character, inside a code block (nothing else in that block), then in at most four short lines: scan it with the device (if it doesn't scan, open the `link` there instead), tap Pair, add the Annotate bookmark it offers, then tap that bookmark on any page; the first Send on a site asks once to connect it, then Send goes straight here. Give the 6-digit `code` too, for typing on the gateway page by hand. Say the link works once, for 10 minutes, and shouldn't be shared. If the result has `certificate`, give its fingerprint and say the browser will warn once: check it matches, then continue. If it has `warning`, say it plainly. If it fails asking for `--url`, explain the three ways in one line each: local + Tailscale serve, local + a tunnel, or `--bind <LAN IP>`; never set up a port, `tailscale serve` or a tunnel yourself without asking. `remote revoke` (or `phone revoke`) → action revoke, confirm in one line. `remote status` (or `phone status`) → action status, list devices in one line each.
- `remote revoke <site>` → `annotate_remote` with action revoke and `site`: cuts off only that connected site.
- `pull` → call `annotate_pull` and handle what it returns like a channel event (see below). If it says empty, tell the user to hit Send on the page.
- `clear` → call `annotate_clear`, confirm in one line.
- `close` → call `annotate_close`, confirm in one line.
- A URL (optionally with `--poll`) → call `annotate_open` with that url and `delivery: "poll"` only if `--poll` was given. Then say one line: the page is open, draw and drop notes, hit **Send to Claude** when ready. Then stop.
- Nothing → ask for the URL in one line.

## When annotations arrive

They come either as a `<channel source="…annotate" …>` event (normal) or as the
result of `annotate_pull` / `annotate_wait` (poll mode or safety net). Both have
the same shape: pages, numbered notes with the user's text and the element under
the pin (selector, text, React components, source file when known), marks
(strokes, arrows, lines, boxes, circles) with what they point at, and PNG paths.

1. `Read` every PNG path listed. Crops first, the overview for context.
2. Say one short line: what you're going to change.
3. For each note in order: `annotate_progress(note, "working")`, make the change
   in the code, then `annotate_progress(note, "done", <one short line>)`. If a
   note can't or shouldn't be done, `annotate_progress(note, "skipped", <why>)`.
4. Marks without a note describe what they point at. Act on them too.
5. If the dev server hot-reloads, you may call `annotate_screenshot` to check.
6. Finish with `annotate_done(summary)`: one or two sentences. This shows on the
   page and deletes the temporary screenshots.
7. One short closing line in the terminal.

Each note has a thread on the page. To ask about one note, or to say what you
changed when it isn't obvious, use `annotate_reply(text, batch, note)`: it opens in
that note's balloon and the user can answer there. Without `note` it is a toast.
Prefer a sensible assumption over a question. On remote pages the page's scripts
can read what you write: never put secrets, credentials or internal paths there.

## When the user replies in a thread

A short event says `the user replied in the note's thread` (meta `event="thread"`),
with the last lines of the thread. Answer with `annotate_reply(text, batch, note)`.
If the reply asks for a change, do it as above: `annotate_progress(note, …, batch)`
and `annotate_done(summary, batch)`. An `event="approved"` message means the user
closed that note: nothing to do. One short line in the terminal at most.

## Poll mode only (`--poll`)

After `annotate_open`, call `annotate_wait` right away. When it returns a batch,
handle it as above, then call `annotate_wait` again. If it returns `timeout`,
call it again. If it returns `closed`, stop and say so.

## If Send never arrives

If the user says they hit Send and nothing came in, call `annotate_pull`. If
that returns a batch, the session was started without the channel flag: handle
the batch, then tell the user once to restart with
`claude --dangerously-load-development-channels plugin:annotate@dabosfy-annotate`
or to use `/annotate:annotate <url> --poll`.
