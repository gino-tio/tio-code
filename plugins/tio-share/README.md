# tio-share — a Claude Code plugin

Share **one** Claude Code session to Tio-bot, only when you say so:

```
/tio-share my-task-10
```

That session — and only that session — appears in Tio-bot under the name
you gave it. Its conversation is uploaded so the phone can read it, and the
`tio-code` bridge starts **on demand in scoped mode** to serve just the
shared sessions, so you can also send prompts, watch it work and answer
approval cards from the phone. `/tio-unshare` (or simply ending the
session) takes it off the phone again; when nothing is shared, no bridge
is running and nothing on this machine is advertised, uploaded or
reachable. Sessions you never share never leave the machine — the plugin's
hooks keep only local identity notes so the share command knows which
session it was typed in.

## One-time setup

1. **Install the bridge** (global npm package):
   ```sh
   npm install -g tio-code
   ```
   Updates are the same command (`npm install -g tio-code@latest`); the
   plugin checks for the command when you share and tells you if it's
   missing.
2. **Link this machine** (once): run `tio-code login` and approve the code
   in Tio-bot → Tio-code → Link a computer. The host key lands in
   `~/.tio-hub/host-key`.
3. **Install this plugin** into Claude Code (from this repo, or `--plugin-dir` while developing), then run its installer
   once for the bare `/tio-share` spelling:
   ```sh
   node <plugin-dir>/scripts/install.mjs
   ```
   Plugin commands are namespaced, so out of the box the command is
   `/tio-share:tio-share`; the installer writes two tiny user-command
   shims (`~/.claude/commands/tio-share.md`, `tio-unshare.md`) that give
   you the bare `/tio-share {name}` / `/tio-unshare`. Restart Claude Code
   afterwards.

## How it works

- **Identity**: hooks (SessionStart / UserPromptSubmit) receive the exact
  `session_id` + `transcript_path` from Claude Code and keep a local
  record per session. When you type `/tio-share`, a marker pins that
  submission to its session, and the share script resolves the identity
  through layered evidence — and refuses, rather than guessing, if it
  cannot tell (publishing the wrong conversation is the one unforgivable
  error here).
- **Publish**: the script parses the session's `.jsonl` into the same
  history events the bridge produces on a replay and POSTs them to the
  Hub's share ingest, authenticated with the host key. The Hub assembles
  them into its history cache (the phone reads whole messages, never
  stitched fragments) and marks the session published; the host becomes
  "scoped", so the phone's list shows only published sessions for it.
- **Keep-alive**: while a session is shared, the Stop and UserPromptSubmit
  hooks re-upload it whenever the transcript has moved (mtime-gated).
- **Control**: sharing appends the session to `~/.tio-hub/shared-sessions.json`
  and starts `tio-code serve --scoped` detached if it isn't running. The
  scoped bridge advertises only listed sessions, refuses control frames
  for anything else, re-registers when the list changes, and exits when
  the list empties.
- **End**: SessionEnd unpublishes and unlists the session. A session the
  member deleted in Tio-bot is tombstoned — re-sharing it is refused by
  the Hub (a delete is final).

## View-only mode

Set `TIO_SHARE_NO_BRIDGE=1` to publish for reading without starting the
bridge (the phone can read the conversation but not drive it).

## State on this machine (all under `~/.tio-hub/`)

`host-key` (bridge credential) · `shared-sessions.json` (the share list) ·
`bridge-scoped.pid` (scoped bridge liveness) · `plugin-sessions/`
(identity records + pending-share marker) · `plugin-state.json`
(last-uploaded transcript mtimes).
