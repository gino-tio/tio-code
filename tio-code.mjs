#!/usr/bin/env node
// Tio-code bridge: runs on the member's Windows PC and lets Tio-bot drive this machine's
// Claude Code sessions (see README.md). It dials OUT to the Hub over WSS (no inbound
// ports), registers the PC, advertises the projects it finds under ~/.claude/projects,
// and spawns the Claude ACP adapter per session in the project folder.
//
//   tio-code login       link this machine to your Tio-bot account (Phase 2a pairing:
//                        prints a one-time code, you approve it in Tio-bot, and the
//                        Hub-issued host key is saved to ~/.tio-hub/host-key)
//   tio-code serve       register with the Hub and serve sessions (auto-reconnects)
//   tio-code serve --scoped
//                        Tio-share mode: serve ONLY the sessions listed in
//                        ~/.tio-hub/shared-sessions.json (written by the Claude
//                        Code plugin when the owner runs /tio-share). Advertises
//                        nothing else, refuses every other session, watches the
//                        file (a re-register follows every change) and exits
//                        when the list becomes empty. The plugin starts this
//                        mode on demand; it is never a resident scanner.
//   tio-code projects    print the advertised project list (the allow-list) and exit
//   tio-code version     print the bridge version and exit
//
// Distribution: this file is also the npm package `tio-code` (bin tio-code) —
// a single dependency-free Node 22+ file, installed with
// `npm install -g tio-code`. The plugin requires the global install.
//
//   HUB_URL       Hub base URL (default https://tio-ai-hub.fly.dev)
//   HUB_APP       the code-host app id from the Hub's app registry (static profiles)
//   HUB_KEY       the app's API key, or HUB_KEY_FILE (default ~/.tio-hub/<app>-key)
//   TIO_CODE_NAME host name shown in Tio-bot (default: the machine's hostname)
//
// Key resolution for serve, first hit wins: HUB_KEY (+HUB_APP) → HUB_APP's key file →
// the dynamic host key saved by `tio-code login` (~/.tio-hub/host-key, or HUB_KEY_FILE
// when set). A dynamic key needs no HUB_APP: the key itself identifies this host.
//   ACP_ADAPTER   adapter command (default pins the version the Hub itself uses,
//                 the Hub's own default adapter version — an unpinned npx
//                 would silently drift to whatever "latest" is on first run)
//
// LLM config: the bridge spawns the adapter with the PC's own environment, so
// Claude Code reaches whatever ANTHROPIC_BASE_URL the PC's
// %USERPROFILE%\.claude\settings.json sets (the Hub's /llm/anthropic on a
// Hub-routed machine, a provider URL on a direct one). The bridge never reads,
// stores or forwards any provider key, and the Hub never sees one either.
//
// ONE exception, step 6a (0.2.4): the bridge reads ONLY env.ANTHROPIC_BASE_URL
// from that same settings file and reports it on the register frame, so the
// Hub can warn when a host bypasses it and can refuse a resume that would 400
// under a different provider (6b). A missing / unreadable / malformed file
// means "unknown" — registration never fails over it.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const log = (msg) => process.stderr.write(`[${new Date().toISOString()}] [tio-code] ${msg}\n`);
const APPROVAL_TIMEOUT_MS = 120_000;
// Tool content forwarded to the phone is capped: a diff is for reviewing on a
// small screen, not for shipping whole files through the relay.
const MAX_TOOL_TEXT = 4_000;
const MAX_TOOL_DIFFS = 4;
const REQUEST_TIMEOUT_MS = 60_000;
const PROMPT_TIMEOUT_MS = 30 * 60_000; // a working turn may run for minutes; only a wedged adapter should trip this
const SCAN_TTL_MS = 15_000;
const SCAN_HEAD_BYTES = 64 * 1024; // cwd / gitBranch live in a session file's first records

const DEFAULT_ADAPTER = 'npx -y @agentclientprotocol/claude-agent-acp@0.99.0';
const VERSION = '0.2.5';

// ---- Tio-share scoped mode -------------------------------------------------
// The share list is the plugin's side of the contract: /tio-share appends one
// entry (after the Hub ingest returns the registry id), /tio-unshare and the
// SessionEnd hook remove it. The bridge in --scoped mode serves exactly this
// list — it is the ONLY thing that makes a session reachable from the phone.

export const SHARES_FILE = () =>
  process.env.TIO_CODE_SHARES_FILE || join(homedir(), '.tio-hub', 'shared-sessions.json');
export const SCOPED_PID_FILE = () => join(homedir(), '.tio-hub', 'bridge-scoped.pid');

/** The parsed share list; [] for a missing/corrupt file (never throws). */
export function loadShares(file = SHARES_FILE()) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed?.sessions;
    if (!Array.isArray(list)) return [];
    return list.filter(
      (s) => s && typeof s.claudeSessionId === 'string' && s.claudeSessionId && typeof s.projectPath === 'string',
    );
  } catch {
    return [];
  }
}

function readSharesRaw(file = SHARES_FILE()) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The advertised projects for scoped mode: shared sessions only, nothing else. */
export function projectsForShares(projects, shares) {
  const out = [];
  for (const p of projects) {
    const ids = new Set(shares.filter((sh) => samePath(sh.projectPath, p.path)).map((sh) => sh.claudeSessionId));
    if (ids.size === 0) continue;
    const sessions = p.sessions.filter((s) => ids.has(s.claudeSessionId));
    if (sessions.length) out.push({ path: p.path, sessions });
  }
  return out;
}

/** Whether a Hub frame addresses a shared session (by registry id or Claude id). */
export function shareAllows(shares, frame) {
  return shares.some(
    (sh) =>
      (sh.registryId && frame.sessionId && sh.registryId === frame.sessionId) ||
      (frame.claudeSessionId && sh.claudeSessionId === frame.claudeSessionId),
  );
}

/** Adds one entry to the share list file (re-reads first; dedupes by Claude id). */
export function appendShare(entry, file = SHARES_FILE()) {
  const list = loadShares(file);
  if (!list.some((s) => s.claudeSessionId === entry.claudeSessionId)) list.push(entry);
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ version: 1, sessions: list }, null, 2)}\n`, { mode: 0o600 });
  return list;
}

/** Removes one session (by Claude id) from the share list file. */
export function removeShare(claudeSessionId, file = SHARES_FILE()) {
  const list = loadShares(file).filter((s) => s.claudeSessionId !== claudeSessionId);
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ version: 1, sessions: list }, null, 2)}\n`, { mode: 0o600 });
  return list;
}

/** Reads just the head of a session file: enough for cwd + gitBranch, never the whole history. */
function readHeadLines(full, maxBytes = SCAN_HEAD_BYTES) {
  const fd = openSync(full, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8').split('\n');
  } finally {
    closeSync(fd);
  }
}

/** One scan of ~/.claude/projects (uncached worker; scanProjects caches it). */
/**
 * Step 6a (0.2.4): the host's model base URL — env.ANTHROPIC_BASE_URL from
 * ~/.claude/settings.json. This is the ONE settings read the bridge makes
 * (see the header note): report-only, so the Hub can warn when a host
 * bypasses it and refuse a resume that would 400 under another provider
 * (6b). Missing / unreadable / malformed / absent key -> null ("unknown"),
 * never an error — registration must never fail over it. No provider key is
 * ever read: ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY are not touched.
 */
export function readModelBaseUrl(settingsPath = join(homedir(), '.claude', 'settings.json')) {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const url = parsed?.env?.ANTHROPIC_BASE_URL;
    return typeof url === 'string' && url.trim() ? url.trim() : null;
  } catch {
    return null;
  }
}

function scanProjectsNow(claudeDir) {
  const projects = new Map(); // cwd -> { path, sessions: [...] }
  if (!existsSync(claudeDir)) return [];
  for (const entry of readdirSync(claudeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(claudeDir, entry.name);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.jsonl')) continue;
      const full = join(dir, file);
      let cwd;
      let branch;
      let model;
      try {
        for (const line of readHeadLines(full)) {
          if (!line.trim()) continue;
          let rec;
          try {
            rec = JSON.parse(line);
          } catch {
            continue; // one malformed (or head-truncated) line must not discard the file
          }
          cwd ??= typeof rec.cwd === 'string' ? rec.cwd : undefined;
          branch ??= typeof rec.gitBranch === 'string' ? rec.gitBranch : undefined;
          // Step 6b (0.2.4): the session's native model — the FIRST assistant
          // record's message.model (the model the session was created with;
          // a later /model switch changes later records, not this one). A
          // session with no assistant record yet reports no model.
          model ??=
            rec.type === 'assistant' && typeof rec.message?.model === 'string' && rec.message.model
              ? rec.message.model
              : undefined;
          if (cwd && branch && model) break;
        }
      } catch {
        continue; // an unreadable file is not a session we can offer
      }
      if (!cwd) continue;
      const p = projects.get(cwd) ?? { path: cwd, sessions: [] };
      p.sessions.push({
        claudeSessionId: file.replace(/\.jsonl$/, ''),
        ...(branch ? { branch } : {}),
        ...(model ? { model } : {}),
        lastActivity: statSync(full).mtime.toISOString(),
      });
      projects.set(cwd, p);
    }
  }
  return [...projects.values()];
}

const scanCache = new Map(); // claudeDir -> { at, projects }

/** Scans ~/.claude/projects: one entry per project folder Claude Code has run in. */
export function scanProjects(claudeDir = join(homedir(), '.claude', 'projects')) {
  const hit = scanCache.get(claudeDir);
  if (hit && Date.now() - hit.at < SCAN_TTL_MS) return hit.projects;
  const projects = scanProjectsNow(claudeDir);
  scanCache.set(claudeDir, { at: Date.now(), projects });
  return projects;
}

const samePath = (a, b) => {
  const norm = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

/**
 * The .jsonl mtime for one session, read FRESH (never the 15 s scan cache):
 * a history replay resumes the file, which rewrites/touches it, so the
 * advertised snapshot's mtime is already stale by the time the replay ends.
 * The history end frame carries this value so the Hub stamps the cache with
 * the mtime the replay actually saw (0.2.3); null when the file is not found
 * (e.g. it moved between the scan and the replay) — the Hub then falls back
 * to the advertised snapshot, as with an older bridge.
 */
export function replaySessionMtime(claudeSessionId, projectPath, claudeDir = join(homedir(), '.claude', 'projects')) {
  if (!claudeSessionId || !projectPath) return null;
  try {
    for (const p of scanProjectsNow(claudeDir)) {
      if (!samePath(p.path, projectPath)) continue;
      return p.sessions.find((s) => s.claudeSessionId === claudeSessionId)?.lastActivity ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

/** Kills a spawned adapter and everything under it, synchronously. */
function killTree(proc, force = false) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      // The adapter runs under cmd.exe (shell) wrapping npx: killing the wrapper alone
      // orphans the adapter and Claude Code under it. taskkill /T takes the whole tree.
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else if (proc.detached) {
      process.kill(-proc.pid, force ? 'SIGKILL' : 'SIGTERM'); // negative pid: the process group
    } else {
      proc.kill(force ? 'SIGKILL' : 'SIGTERM');
    }
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/** Caps a string for the relay, flagging when it was cut. */
function capped(text, max = MAX_TOOL_TEXT) {
  const s = String(text ?? '');
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
}

/**
 * The reviewable payload of a tool_call update, in the bot's vocabulary:
 * file diffs (path + old/new text) and plain text content (e.g. a command's
 * output), each capped. Returns {} when the update carries neither, so most
 * tool events stay as small as they were before Phase 4.
 */
function toolContent(content) {
  if (!Array.isArray(content)) return {};
  const diffs = [];
  const texts = [];
  for (const part of content) {
    if (part?.type === 'diff' && diffs.length < MAX_TOOL_DIFFS) {
      const oldT = capped(part.oldText);
      const newT = capped(part.newText);
      diffs.push({
        path: String(part.path ?? ''),
        oldText: oldT.text,
        newText: newT.text,
        ...(oldT.truncated || newT.truncated ? { truncated: true } : {}),
      });
    } else if (part?.type === 'content' && part.content?.type === 'text') {
      texts.push(String(part.content.text ?? ''));
    }
  }
  const out = {};
  if (diffs.length) out.diffs = diffs;
  const joined = texts.join('');
  if (joined) {
    const t = capped(joined);
    out.text = t.text;
    if (t.truncated) out.truncated = true;
  }
  return out;
}

/** Minimal ACP client over the adapter's stdio (newline-delimited JSON-RPC). */
class AcpSession {
  constructor(cwd, hub, registryId) {
    this.cwd = cwd;
    // While tagHistory is set (a history load is replaying the saved
    // conversation), every session-event goes out marked `history: true`, so
    // the phone files it as the previous conversation instead of a live answer.
    this.tagHistory = false;
    this.hub = (frame) => {
      if (frame.type === 'session-event' && this.tagHistory) {
        hub({ ...frame, event: { ...frame.event, history: true } });
      } else {
        hub(frame);
      }
    };
    this.registryId = registryId;
    this.prompting = false;
    this.ready = null; // start() promise: resolves to the adapter session id.
    // A prompt that arrives while start() is still running must await it —
    // prompt() with no acpSessionId sends a session/prompt the adapter
    // rejects with -32602 "Invalid params" (0.2.2 race fix, 2026-11-26).
    this.nextId = 0;
    this.waiting = new Map();
    this.buf = '';
    this.decoder = new StringDecoder('utf8'); // a multibyte char split across chunks must not corrupt the line
    this.pendingApprovals = new Map(); // acp request id -> { resolve, title, options } — the payload is retained so loadHistory() can re-emit a still-pending card on open (0.2.5)
    this.lastCommands = []; // last available_commands_update, replayed at prompt start
    this.dead = false;
  }

  async start(resumeClaudeSessionId) {
    const cmd = (process.env.ACP_ADAPTER || DEFAULT_ADAPTER).split(' ');
    // The adapter (and Claude Code under it) inherits this PC's environment:
    // proxy variables and the direct-Kimi .claude/settings.json do the rest. The Hub
    // host key is stripped first — tools the agent runs must not inherit it.
    const { HUB_KEY, HUB_KEY_FILE, ...adapterEnv } = process.env;
    this.proc = spawn(cmd[0], cmd.slice(1), {
      cwd: this.cwd,
      env: adapterEnv,
      shell: process.platform === 'win32',
      detached: process.platform !== 'win32', // own process group, so killTree can take the tree
    });
    this.proc.stdout.on('data', (d) => this.onData(d));
    this.proc.stderr.on('data', (d) => log(`adapter ${this.registryId}: ${d.toString().trim().slice(0, 300)}`));
    this.proc.on('error', (err) => this.onAdapterDead(`adapter failed to start (${err.message})`));
    this.proc.on('exit', (code) => this.onAdapterDead(`adapter exited (${code})`));
    await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'tio-code', version: '1' } });
    if (resumeClaudeSessionId) {
      try {
        const r = await this.request('session/load', { sessionId: resumeClaudeSessionId, cwd: this.cwd, mcpServers: [] });
        this.acpSessionId = r?.sessionId ?? resumeClaudeSessionId;
        return this.acpSessionId;
      } catch {
        log(`session ${resumeClaudeSessionId} would not load; starting a new one`);
        this.hub({
          type: 'session-event',
          sessionId: this.registryId,
          event: { type: 'status', state: 'resume-failed', note: 'the saved session would not load; a new session was started' },
        });
      }
    }
    const r = await this.request('session/new', { cwd: this.cwd, mcpServers: [] });
    this.acpSessionId = r.sessionId;
    return this.acpSessionId;
  }

  /** The adapter is gone: nothing it owed us will ever arrive — settle every waiter. */
  onAdapterDead(reason) {
    if (this.dead) return;
    this.dead = true;
    this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'error', error: reason } });
    const err = new Error(reason);
    for (const w of this.waiting.values()) w.reject(err);
    this.waiting.clear();
    // Pending approvals resolve as denied (null): an unanswered request must never run.
    for (const entry of this.pendingApprovals.values()) entry.resolve(null);
    this.pendingApprovals.clear();
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.dead) return Promise.reject(new Error('adapter is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`adapter did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();
      this.waiting.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        this.waiting.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  notify(method, params) {
    try {
      this.proc?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // The adapter is gone; onAdapterDead has already settled the session.
    }
  }

  async prompt(text, images = []) {
    // Defence in depth (0.2.2): never send session/prompt without an adapter
    // session id. The prompt handler normally awaits this.ready first, but
    // any path that reaches here early must wait for start — or fail with a
    // clear message — instead of sending a malformed request the adapter
    // rejects with -32602 "Invalid params".
    if (!this.acpSessionId) {
      if (this.ready) {
        try {
          await this.ready;
        } catch (err) {
          this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'error', error: `session failed to start: ${err.message}` } });
          return;
        }
      }
      if (!this.acpSessionId) {
        this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'error', error: 'session is still starting' } });
        return;
      }
    }
    this.prompting = true;
    this.hub({ type: 'session-status', sessionId: this.registryId, status: 'running' });
    // The adapter advertises the command list once, right after session setup —
    // typically before any client is listening, so the live push is usually lost.
    // Replay the cached list at the start of every prompt, where the phone's
    // stream is guaranteed to be open.
    if (this.lastCommands.length) {
      this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'commands', commands: this.lastCommands } });
    }
    try {
      const { stopReason } = await this.request(
        'session/prompt',
        {
          sessionId: this.acpSessionId,
          prompt: [
            { type: 'text', text },
            // Pictures the member attached in the app (0.2.2): ACP image
            // blocks after the text. Malformed entries are dropped, never
            // allowed to fail the whole prompt.
            ...images
              .filter((img) => img && typeof img.data === 'string' && typeof img.mimeType === 'string')
              .map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType })),
          ],
        },
        PROMPT_TIMEOUT_MS,
      );
      this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'done', stopReason } });
    } catch (err) {
      this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'error', error: String(err?.message ?? err) } });
    } finally {
      this.prompting = false;
    }
  }

  /**
   * Replay the saved conversation so the phone can show it when a session is
   * opened (the registry stores no message content, by design). The adapter
   * replays the full history inside session/load before answering it, so
   * every replayed update lands while tagHistory is set and reaches the app
   * marked as history; a {type:'history'} marker closes the sequence. A
   * session whose adapter has not started yet is started by the caller
   * (ensureSession with the tag already on) — this path covers a live one.
   */
  async loadHistory() {
    if (this.prompting) {
      // (0.2.5) Approval-card replay: a turn blocked on session/request_permission
      // still holds its pending approval in this.pendingApprovals. Re-emit it
      // before the busy marker, so opening the session shows the card instead
      // of status only. First the waiting-approval status, then the approval
      // event in the exact live shape — untagged: tagHistory is false on this
      // path, so hub() does not mark it history:true (a tagged approval would
      // be swallowed by the Hub's statusForEvent and filed as replay by the
      // app). No new promise or timer: the original 120 s timeout still owns
      // the request; this only re-sends the frame.
      for (const [requestId, pending] of this.pendingApprovals) {
        this.hub({ type: 'session-status', sessionId: this.registryId, status: 'waiting-approval' });
        this.hub({
          type: 'session-event',
          sessionId: this.registryId,
          event: { type: 'approval', requestId, title: pending.title, options: pending.options },
        });
      }
      this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'history', phase: 'error', message: 'session is busy' } });
      return;
    }
    this.tagHistory = true;
    try {
      if (this.dead) throw new Error('adapter is not running');
      if (this.acpSessionId) {
        await this.request('session/load', { sessionId: this.acpSessionId, cwd: this.cwd, mcpServers: [] });
      }
      // (0.2.3) stamp the end frame with the post-replay file mtime: the
      // resume touched the .jsonl, so the advertised snapshot's mtime is
      // already stale — the Hub stamps the cache with this value instead.
      const sourceMtime = replaySessionMtime(this.acpSessionId, this.cwd);
      this.hub({
        type: 'session-event',
        sessionId: this.registryId,
        event: { type: 'history', phase: 'end', ...(sourceMtime ? { sourceMtime } : {}) },
      });
    } catch (err) {
      this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'history', phase: 'error', message: String(err?.message ?? err) } });
    } finally {
      this.tagHistory = false;
    }
  }

  stop() {
    if (this.acpSessionId) this.notify('session/cancel', { sessionId: this.acpSessionId });
  }

  kill() {
    this.stop();
    killTree(this.proc);
  }

  /** SIGINT path: the tree kill must be issued synchronously, before the process exits. */
  killNow() {
    this.stop();
    killTree(this.proc, true);
  }

  /** A Hub approval answer for a pending session/request_permission. */
  answerApproval(requestId, optionId) {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return;
    this.pendingApprovals.delete(requestId);
    pending.resolve(optionId);
  }

  onData(chunk) {
    this.buf += this.decoder.write(chunk);
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      if (line.trim()) void this.onLine(line);
    }
  }

  async onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && !msg.method && this.waiting.has(msg.id)) {
      const w = this.waiting.get(msg.id);
      this.waiting.delete(msg.id);
      if (msg.error) {
        // Keep the adapter's error code next to its message: the code is what
        // identifies the failure (-32602 "Invalid params" is a malformed
        // request, -32002 "Resource not found" an unknown session id), and
        // the bridge log had neither before 0.2.2.
        const code = msg.error.code !== undefined ? `adapter error ${msg.error.code}: ` : '';
        log(`adapter request ${msg.id} failed: ${code}${msg.error.message ?? 'adapter error'}`);
        w.reject(new Error(`${code}${msg.error.message ?? 'adapter error'}`));
      } else {
        w.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'session/update') {
      const u = msg.params?.update ?? {};
      // Translate ACP updates into the bot's event vocabulary.
      if (u.sessionUpdate === 'user_message_chunk' && u.content?.type === 'text') {
        // Only a history replay produces these: the member's own past prompts.
        // A live turn's prompt is never echoed back by the adapter.
        this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'user', text: u.content.text } });
      } else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
        this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'delta', text: u.content.text } });
      } else if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.type === 'text') {
        this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'thought', text: u.content.text } });
      } else if (u.sessionUpdate === 'available_commands_update') {
        const commands = (u.availableCommands ?? [])
          .filter((cmd) => typeof cmd?.name === 'string' && cmd.name)
          .map((cmd) => ({ name: cmd.name, description: String(cmd.description ?? '') }));
        this.lastCommands = commands;
        if (commands.length) {
          this.hub({ type: 'session-event', sessionId: this.registryId, event: { type: 'commands', commands } });
        }
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        this.hub({
          type: 'session-event',
          sessionId: this.registryId,
          event: { type: 'tool', toolCallId: u.toolCallId, title: u.title, status: u.status, ...toolContent(u.content) },
        });
      }
      return;
    }
    if (msg.method === 'session/request_permission') {
      // Approvals default to DENY on timeout: an unanswered request must never run.
      const requestId = msg.id;
      const options = msg.params?.options ?? [];
      const title = msg.params?.toolCall?.title ?? 'a tool';
      this.hub({ type: 'session-status', sessionId: this.registryId, status: 'waiting-approval' });
      this.hub({
        type: 'session-event',
        sessionId: this.registryId,
        event: { type: 'approval', requestId, title, options },
      });
      const chosen = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pendingApprovals.delete(requestId);
          resolve(null);
        }, APPROVAL_TIMEOUT_MS);
        timer.unref?.();
        this.pendingApprovals.set(requestId, {
          title,
          options,
          resolve: (optionId) => {
            clearTimeout(timer);
            resolve(optionId);
          },
        });
      });
      this.hub({ type: 'session-status', sessionId: this.registryId, status: 'running' });
      const option = chosen ? options.find((o) => o.optionId === chosen) : options.find((o) => o.kind?.startsWith('reject'));
      try {
        this.proc.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: requestId,
            result: option
              ? { outcome: { outcome: 'selected', optionId: option.optionId } }
              : { outcome: { outcome: 'cancelled' } },
          })}\n`,
        );
      } catch {
        // The adapter died while the approval was pending; nothing left to answer.
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      try {
        this.proc.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `tio-code does not handle ${msg.method}` } })}\n`,
        );
      } catch {
        // Adapter gone; ignore.
      }
    }
  }
}

/**
 * The Hub base URL, refusing plaintext: the host key and all session content ride
 * this connection. Plain http is only acceptable for a Hub on this same machine.
 */
function hubBase() {
  const hubUrl = process.env.HUB_URL || 'https://tio-ai-hub.fly.dev';
  const u = new URL(hubUrl);
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  if (u.protocol === 'http:' && !local) {
    log(`refusing a plaintext HUB_URL (${hubUrl}) — use https, or localhost for a local Hub`);
    process.exit(2);
  }
  return hubUrl.replace(/\/+$/, '');
}

const HOST_KEY_FILE = () => process.env.HUB_KEY_FILE || join(homedir(), '.tio-hub', 'host-key');

/**
 * Phase 2a pairing: ask the Hub for a one-time code, print it for the member to
 * approve in Tio-bot ("Tio-code → Link a computer"), then poll the claim endpoint
 * with this process's claim token until the minted host key comes back. The code
 * alone is worthless to anyone else: only the claim token — generated here, never
 * shown, only its hash sent up front — can collect the key, and only once.
 */
async function login() {
  const hubUrl = hubBase();
  const claimToken = randomBytes(32).toString('base64url');
  const claimHash = createHash('sha256').update(claimToken).digest('hex');
  const name = process.env.TIO_CODE_NAME || hostname();
  let started;
  try {
    const res = await fetch(`${hubUrl}/api/v1/code/pairings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, platform: `${platform()} ${process.arch}`, claim_hash: claimHash }),
    });
    if (!res.ok) throw new Error(`the Hub answered ${res.status}`);
    started = await res.json();
  } catch (err) {
    log(`could not start pairing: ${err.message}`);
    process.exit(1);
  }
  const deadline = new Date(started.expires_at).getTime();
  console.log(`\nLink this computer to your Tio-bot account:\n`);
  console.log(`  1. Open Tio-bot → Tio-code → Link a computer`);
  console.log(`  2. Enter this code:  ${started.code}\n`);
  console.log(`Waiting for approval (the code expires at ${new Date(deadline).toLocaleTimeString()})…`);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    let claim;
    try {
      const res = await fetch(`${hubUrl}/api/v1/code/pairings/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairing_id: started.pairing_id, claim_token: claimToken }),
      });
      if (res.status === 403 || res.status === 404) {
        log('the Hub refused the claim — start again with tio-code login');
        process.exit(1);
      }
      if (!res.ok) continue; // a transient Hub error must not kill a 10-minute window
      claim = await res.json();
    } catch {
      continue; // network blip; keep polling until the code expires
    }
    if (claim.status === 'approved') {
      const file = HOST_KEY_FILE();
      mkdirSync(join(homedir(), '.tio-hub'), { recursive: true, mode: 0o700 });
      // 0600: this file IS the machine's credential. (Mode bits are advisory on
      // Windows, where the profile folder's ACLs do the same job.)
      writeFileSync(file, `${claim.key}\n`, { mode: 0o600 });
      console.log(`\nLinked as host ${claim.host_id}. Host key saved to ${file} — keep it secret.`);
      console.log(`Run the bridge with:  tio-code serve`);
      return;
    }
    if (claim.status === 'expired' || claim.status === 'claimed') {
      log(`pairing ${claim.status} — run tio-code login again`);
      process.exit(1);
    }
    // 'pending': keep waiting.
  }
  log('the pairing code expired without approval — run tio-code login again');
  process.exit(1);
}

function serve() {
  // Scoped mode is checked before anything else: with nothing shared there
  // is nothing to serve, and the bridge must not even connect (the plugin
  // starts this mode on demand, per share).
  const scoped = process.argv.includes('--scoped') || process.env.TIO_CODE_SCOPED === '1';
  let shares = scoped ? loadShares() : [];
  if (scoped && shares.length === 0) {
    log(`scoped mode: no shared sessions in ${SHARES_FILE()} — nothing to serve`);
    process.exit(0);
  }
  const hubUrl = hubBase();
  const app = process.env.HUB_APP;
  let key = process.env.HUB_KEY;
  if (!key && app) {
    const file = process.env.HUB_KEY_FILE || join(homedir(), '.tio-hub', `${app}-key`);
    try {
      key = readFileSync(file, 'utf8').trim();
    } catch {
      log(`set HUB_KEY, or put the key in ${file}`);
      process.exit(2);
    }
  }
  if (!key && !app) {
    // Dynamic host key (Phase 2a): saved by `tio-code login`, no app id involved.
    try {
      key = readFileSync(HOST_KEY_FILE(), 'utf8').trim();
    } catch {
      log('no host key found — run tio-code login to link this machine, or set HUB_APP + HUB_KEY');
      process.exit(2);
    }
  }
  if (!key) {
    log('set HUB_KEY, or put the key in a key file');
    process.exit(2);
  }

  const sessions = new Map(); // registry id -> AcpSession
  let ws;
  let backoff = 1000;
  let stopped = false;

  const send = (frame) => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch (err) {
      // A throw here (a socket that died under the `ws` package) must never
      // kill the bridge: the watchdog below sees the missing acks and reconnects.
      log(`send failed: ${err.message}`);
    }
  };

  const ensureSession = async (frame, prepare) => {
    let s = sessions.get(frame.sessionId);
    if (s) return s;
    // Scoped gate, before anything spawns (defence in depth — the Hub's list
    // filter is the visibility gate, this is the control gate). A frame that
    // carries a Claude session id is asking for an EXISTING conversation:
    // in scoped mode it must be on the share list. A frame without one is a
    // phone-born session starting fresh — allowed, but only inside an
    // advertised project (below), which in scoped mode means a shared one;
    // once started it joins the share list (see the session-started path),
    // so it stays resumable across bridge restarts like any other share.
    if (scoped && frame.claudeSessionId && !shareAllows(shares, frame)) {
      throw new Error(`session is not shared on this host: ${frame.sessionId}`);
    }
    // Allow-list, re-validated here before anything spawns: the bridge is the source of
    // truth for which folders exist on this PC. Anything not advertised is refused.
    const projects = scoped ? projectsForShares(scanProjects(), shares) : scanProjects();
    const project = projects.find((p) => samePath(p.path, frame.projectPath ?? ''));
    if (!project) throw new Error(`project not advertised by this host: ${frame.projectPath}`);
    s = new AcpSession(project.path, send, frame.sessionId);
    if (prepare) prepare(s);
    sessions.set(frame.sessionId, s);
    // (0.2.2) store the start promise on the session: a prompt frame that
    // lands while start() is still running must await it instead of
    // prompting an adapter session that has no id yet (see prompt()).
    s.ready = s.start(frame.claudeSessionId);
    let claudeSessionId;
    try {
      claudeSessionId = await s.ready;
    } catch (err) {
      // A session whose adapter never started is unusable: drop it so a
      // later prompt re-creates it instead of prompting a corpse.
      sessions.delete(frame.sessionId);
      throw err;
    }
    send({ type: 'session-started', sessionId: frame.sessionId, claudeSessionId });
    if (scoped && !frame.claudeSessionId) {
      // Phone-born on a scoped host: it was created from the owner's phone,
      // so it is a share by origin. Joining the list keeps it visible and
      // resumable; the watcher picks the file change up and re-registers.
      shares = appendShare({
        claudeSessionId,
        registryId: frame.sessionId,
        projectPath: project.path,
        name: frame.name ?? '',
      });
    }
    return s;
  };

  const onFrame = async (frame) => {
    switch (frame.type) {
      case 'registered':
        log(`registered with the Hub as host ${frame.hostId}`);
        return;
      case 'start-session':
        await ensureSession(frame).catch((err) => {
          send({ type: 'session-event', sessionId: frame.sessionId, event: { type: 'error', error: err.message } });
        });
        return;
      case 'prompt': {
        log(`prompt frame for ${frame.sessionId} (${(frame.text ?? '').length} chars)`);
        // A prompt for a session with no live adapter loads (resumes) it first.
        const s =
          sessions.get(frame.sessionId) ??
          (await ensureSession({ ...frame, projectPath: frame.projectPath }).catch((err) => {
            send({ type: 'session-event', sessionId: frame.sessionId, event: { type: 'error', error: err.message } });
            return undefined;
          }));
        if (s) {
          // (0.2.2) the session may still be starting — a prompt sent within
          // ~2.5 s of create used to reach the adapter with no session id and
          // come back as -32602 "Invalid params". Wait for start; prompt()
          // itself waits again as defence in depth.
          try {
            await s.ready;
          } catch (err) {
            send({ type: 'session-event', sessionId: frame.sessionId, event: { type: 'error', error: `session failed to start: ${err.message}` } });
            return;
          }
          const images = Array.isArray(frame.images) ? frame.images : [];
          await s.prompt(frame.text, images);
        }
        return;
      }
      case 'load': {
        // The phone opened this session and wants its saved conversation. A
        // live adapter replays via session/load; a cold one is started with
        // the history tag already on, so its start-up replay is marked too.
        const live = sessions.get(frame.sessionId);
        if (live) {
          // (0.2.2) same race as prompt: loadHistory() without an adapter
          // session id ends the history sequence early, before the start-up
          // replay arrives. Wait for start first; if start failed,
          // loadHistory() reports the dead adapter itself.
          await live.ready?.catch(() => {});
          await live.loadHistory();
          return;
        }
        if (!frame.claudeSessionId) {
          send({ type: 'session-event', sessionId: frame.sessionId, event: { type: 'history', phase: 'end' } });
          return;
        }
        const s = await ensureSession(frame, (x) => {
          x.tagHistory = true;
        }).catch((err) => {
          send({ type: 'session-event', sessionId: frame.sessionId, event: { type: 'history', phase: 'error', message: err.message } });
          return undefined;
        });
        if (s) {
          // (0.2.3) same post-replay stamp as loadHistory's end frame: the
          // cold start's resume touched the file during the replay.
          const sourceMtime = replaySessionMtime(s.acpSessionId, s.cwd);
          send({
            type: 'session-event',
            sessionId: frame.sessionId,
            event: { type: 'history', phase: 'end', ...(sourceMtime ? { sourceMtime } : {}) },
          });
          s.tagHistory = false;
        }
        return;
      }
      case 'stop-session': {
        const s = sessions.get(frame.sessionId);
        if (s) {
          s.kill();
          sessions.delete(frame.sessionId);
        }
        send({ type: 'session-status', sessionId: frame.sessionId, status: 'done' });
        return;
      }
      case 'approval': {
        const s = sessions.get(frame.sessionId);
        s?.answerApproval(frame.requestId, frame.optionId);
        return;
      }
      default:
        return;
    }
  };

  // The advertised session list, as last sent to the Hub. The periodic
  // re-register below sends unconditionally (0.2.3, history freshness):
  // the Hub only refreshes the snapshot age on a register frame, so a
  // change-gated timer left idle hosts stale past the 60 s verdict window.
  let lastAdvertised = '';

  const registerFrame = () => ({
    type: 'register',
    name: process.env.TIO_CODE_NAME || hostname(),
    platform: `${platform()} ${process.arch}`,
    version: VERSION,
    // Step 6a (0.2.4): re-read on every register (connect + the 60 s
    // re-register + scoped-list change), so a settings change is picked up
    // within a minute. Null when unknown — the Hub treats it as such.
    modelBaseUrl: readModelBaseUrl(),
    projects: scoped ? projectsForShares(scanProjects(), shares) : scanProjects(),
    ...(scoped ? { scoped: true } : {}),
  });

  const connect = () => {
    const url = new URL('/api/v1/code/host', hubUrl);
    // Static profiles address their app; a dynamic host key identifies itself, so
    // the ?app= parameter stays off and the Hub takes the key-only path.
    if (app) url.searchParams.set('app', app);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    const sock = new WebSocket(url, { headers: { authorization: `Bearer ${key}` } });
    ws = sock;
    sock.addEventListener('open', () => {
      backoff = 1000;
      lastAck = null; // fresh socket, fresh ack cycle (see the watchdog below)
      const frame = registerFrame();
      lastAdvertised = JSON.stringify(frame.projects);
      send(frame);
      log(`connected to ${url.host} as ${app ?? 'a dynamic host key'}${scoped ? ` (scoped: ${shares.length} shared)` : ''}`);
    });
    sock.addEventListener('message', (ev) => {
      let frame;
      try {
        frame = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      } catch {
        return;
      }
      if (frame.type === 'heartbeat-ack') lastAck = Date.now();
      void onFrame(frame).catch((err) => log(`frame failed: ${err.message}`));
    });
    sock.addEventListener('error', () => log('socket error (wrong URL or key? the Hub answers 401/403 before the upgrade)'));
    sock.addEventListener('close', () => {
      if (stopped || sock !== ws) return; // abandoned by the watchdog: a fresh socket already serves
      log(`disconnected; retrying in ${Math.round(backoff / 1000)}s`);
      // Deliberately ref'd: an unref'd retry let the process exit before the
      // timer fired, so a Hub redeploy silently killed the bridge (0.2.0).
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    });
  };

  // Heartbeat + liveness watchdog (single intervals for the bridge's life, not
  // one per connection). A bridge's job is to stay resident, so these are
  // deliberately ref'd — the scoped empty-share path exits explicitly.
  // The Hub acks every heartbeat; a socket the peer silently dropped
  // (half-open after a VPN/network flap) never fires 'close' on either side,
  // so the missing acks are the only proof the connection is dead. The
  // watchdog arms on the first ack, so a bridge running against a pre-ack Hub
  // simply never arms it.
  setInterval(() => send({ type: 'heartbeat' }), 25_000);
  // Re-register on a timer (session-list fix, 2026-11-26; unconditional
  // since 0.2.3, history-freshness fix): a session opened in the terminal
  // after the bridge started only reaches the Hub — and the app's list —
  // when the bridge re-advertises it, and GET /history only trusts a
  // snapshot younger than 60 s, so an idle host must re-register even when
  // nothing changed. The scan is cached for 15 s, so this is cheap.
  setInterval(() => {
    if (stopped || ws?.readyState !== WebSocket.OPEN) return;
    const frame = registerFrame();
    lastAdvertised = JSON.stringify(frame.projects);
    send(frame);
  }, 60_000);
  let lastAck = null;
  setInterval(() => {
    if (stopped || ws?.readyState !== WebSocket.OPEN || lastAck === null) return;
    if (Date.now() - lastAck > 75_000) {
      log('no heartbeat ack from the Hub for 75s — reconnecting');
      lastAck = null;
      const dead = ws;
      ws = undefined; // abandon: the stale socket's late 'close' must not reconnect twice
      try {
        dead.close();
      } catch {
        // Already gone.
      }
      connect();
    }
  }, 10_000);

  if (scoped) {
    // The plugin finds a running scoped bridge through this pidfile (and its
    // liveness), so a second share never starts a second bridge.
    try {
      mkdirSync(join(homedir(), '.tio-hub'), { recursive: true, mode: 0o700 });
      writeFileSync(SCOPED_PID_FILE(), `${process.pid}\n`, { mode: 0o600 });
    } catch {
      // A failed pidfile must not stop the bridge from serving.
    }
    process.on('exit', () => {
      try {
        if (readFileSync(SCOPED_PID_FILE(), 'utf8').trim() === String(process.pid)) {
          rmSync(SCOPED_PID_FILE(), { force: true });
        }
      } catch {
        // Already gone.
      }
    });
    // Poll the share list (fs.watch is flaky across editors/AV on Windows):
    // a change re-registers with the new list; an empty list shuts the
    // bridge down — nothing shared means nothing resident.
    let lastRaw = readSharesRaw();
    const watch = setInterval(() => {
      const raw = readSharesRaw();
      if (raw === lastRaw) return;
      lastRaw = raw;
      shares = loadShares();
      if (shares.length === 0) {
        log('scoped mode: the share list is empty — shutting down');
        stopped = true;
        for (const s of sessions.values()) s.killNow();
        try {
          ws?.close(1000, 'no shared sessions');
        } catch {
          // Already closed.
        }
        process.exit(0);
      }
      log(`scoped mode: share list changed (${shares.length} shared) — re-registering`);
      if (ws?.readyState === WebSocket.OPEN) {
        const frame = registerFrame();
        lastAdvertised = JSON.stringify(frame.projects);
        send(frame);
      }
    }, 2000);
    watch.unref?.();
  }

  process.on('SIGINT', () => {
    stopped = true;
    // Issue every tree kill synchronously BEFORE exiting: a deferred kill scheduled
    // with setTimeout would never run once process.exit lands, orphaning adapters.
    for (const s of sessions.values()) s.killNow();
    ws?.close(1000, 'bridge stopped');
    process.exit(0);
  });
  connect();
}

const cmd = process.argv[2] ?? 'serve';
if (cmd === 'login') {
  await login();
} else if (cmd === 'version') {
  console.log(VERSION);
} else if (cmd === 'projects') {
  const projects = scanProjects();
  for (const p of projects) {
    console.log(`${p.path}  (${p.sessions.length} session${p.sessions.length === 1 ? '' : 's'})`);
    for (const s of p.sessions) console.log(`  ${s.claudeSessionId}${s.branch ? `  ${s.branch}` : ''}  ${s.lastActivity ?? ''}`);
  }
  if (!projects.length) console.log('no projects found under ~/.claude/projects');
} else if (cmd === 'serve') {
  serve();
} else {
  log(`unknown command "${cmd}" — use: tio-code login | tio-code serve [--scoped] | tio-code projects | tio-code version`);
  process.exit(2);
}
