# tio-code

The tio-code bridge: it runs on your own Windows PC or Mac, dials **out** to
the Tio Hub over WSS (no inbound ports), and lets
[Tio-bot](https://bot.toolution.net) drive your local Claude Code sessions —
prompts, streamed replies, tool diffs and approval cards on your phone.

Your LLM configuration never passes through the bridge or the Hub: Claude
Code keeps using your own `~/.claude/settings.json` (provider, keys, models)
exactly as in the terminal. The bridge never reads, stores or forwards any
provider key — and the Hub never sees one either. The one thing it does read
from that file is `env.ANTHROPIC_BASE_URL`, report-only, so the Hub can warn
when a host bypasses it; a missing or unreadable file just means "unknown".

## What you need

- Node 22+
- Claude Code installed on the machine
- A Tio-bot account — the bridge talks to a Tio Hub, and the Hub is the
  server side of this system. The Hub itself is **not** open source; the
  hosted Hub is at `https://tio-ai-hub.fly.dev` and that is the default.
  If you run your own Hub, point the bridge at it with `HUB_URL`.

## Install

```sh
npm install -g tio-code
```

Update later with the same command (`npm install -g tio-code@latest`).

## Use

```sh
tio-code login            # one-time: prints a code, approve it in Tio-bot
                          # ("Tio-code → Link a computer"); the host key is
                          # saved to ~/.tio-hub/host-key
tio-code serve            # register this machine and serve all its sessions
tio-code serve --scoped   # Tio-share mode: serve ONLY the sessions shared
                          # from inside Claude Code with /tio-share
                          # (used by the tio-share Claude Code plugin, which
                          # starts and stops this mode on demand)
tio-code projects         # list the projects this machine would advertise
tio-code version
```

Pairing (`login`) works like this: the bridge asks the Hub for a one-time
code and prints it. You approve that code in Tio-bot, the Hub mints a host
key, and the bridge saves it to `~/.tio-hub/host-key` (mode `0600` — that
file **is** this machine's credential, keep it secret). The code alone is
worthless to anyone else: only the claim token generated on this machine
can collect the key, and only once.

With the **[tio-share plugin](plugins/tio-share/)** installed in Claude Code
you normally never run `serve` yourself: typing `/tio-share {name}` in a
session publishes just that session to Tio-bot and starts the scoped bridge
for it; unsharing (or ending the session) stops it again. Nothing is
advertised, uploaded or reachable from the phone before you share it.

## How it works

- The bridge scans `~/.claude/projects`, advertises the projects it finds,
  and spawns the Claude ACP adapter
  (`@agentclientprotocol/claude-agent-acp`, pinned version) per session, in
  the project folder.
- It connects out to the Hub with a WebSocket, re-registers every 60 s, and
  reconnects with backoff (a missing heartbeat ack also triggers a
  reconnect, so half-open sockets after a network flap recover).
- Tool output forwarded to the phone is capped (4,000 chars, max 4 diffs):
  a diff is for reviewing on a small screen, not for shipping whole files
  through the relay.
- Approval requests from the agent become approval cards in Tio-bot.
  Approvals default to **deny** on timeout — an unanswered request never
  runs.
- The adapter inherits this machine's environment (proxy variables and
  your own Claude settings do the rest), except the Hub host key, which is
  stripped first — tools the agent runs must not inherit it.
- Plain-text HTTP to a Hub is refused unless the Hub is on localhost.

## Environment

| Variable | Meaning |
|---|---|
| `HUB_URL` | Hub base URL (default `https://tio-ai-hub.fly.dev`; https required unless localhost) |
| `TIO_CODE_NAME` | Host name shown in Tio-bot (default: machine hostname) |
| `HUB_APP` / `HUB_KEY` / `HUB_KEY_FILE` | Static app-profile auth (deployments that don't use `tio-code login`) |
| `ACP_ADAPTER` | ACP adapter command (default pins `@agentclientprotocol/claude-agent-acp@0.99.0`) |
| `TIO_CODE_SHARES_FILE` | Share-list path override (default `~/.tio-hub/shared-sessions.json`) |
| `TIO_CODE_SCOPED` | `1` = scoped mode without the `--scoped` flag |

## Security notes

- **No keys in this repo.** There are no API keys, tokens, host keys or
  credentials anywhere in this repository — the bridge reads its host key
  from `~/.tio-hub/host-key` at runtime, and your LLM keys stay in your
  own `~/.claude/settings.json`. Never commit a `~/.tio-hub/` file.
- The bridge only ever dials out. It opens no listening port.
- Scoped mode (`--scoped`) serves exactly the sessions listed in
  `shared-sessions.json` and refuses everything else, including control
  frames for unshared sessions.

## Layout

- `tio-code.mjs` — the whole bridge: one dependency-free Node file.
- `plugins/tio-share/` — the companion Claude Code plugin (`/tio-share`,
  `/tio-unshare`). See its README.

## License

MIT — see [LICENSE](LICENSE).
