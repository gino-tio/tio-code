// Tio-share plugin — shared library for the command + hook scripts.
//
// Machine-local state lives in ONE place, ~/.tio-hub, beside the bridge's
// own files (host-key, shared-sessions.json, bridge-scoped.pid):
//   plugin-sessions/<session_id>.json   identity records written by hooks
//   plugin-sessions/pending-share.json  the hook's marker for a just-typed
//                                       /tio-share (see resolveIdentity)
//   plugin-state.json                   last-uploaded transcript mtimes
//
// Nothing in here runs, reads or sends anything until a script is invoked:
// the hooks only record identity (and, for ALREADY-shared sessions, refresh
// the upload); the upload itself starts with the user's /tio-share.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const TIO_DIR = () => join(homedir(), '.tio-hub');
export const HOST_KEY_FILE = () => process.env.HUB_KEY_FILE || join(TIO_DIR(), 'host-key');
export const SHARES_FILE = () =>
  process.env.TIO_CODE_SHARES_FILE || join(TIO_DIR(), 'shared-sessions.json');
export const SESSIONS_DIR = () => join(TIO_DIR(), 'plugin-sessions');
export const STATE_FILE = () => join(TIO_DIR(), 'plugin-state.json');
export const SCOPED_PID_FILE = () => join(TIO_DIR(), 'bridge-scoped.pid');

const MAX_TOOL_TEXT = 4_000; // same cap as the bridge's tool forwarding
export const capped = (s, max = MAX_TOOL_TEXT) => {
  const t = String(s ?? '');
  return t.length > max ? t.slice(0, max) : t;
};

export const samePath = (a, b) => {
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, obj) {
  ensureDir(join(file, '..'));
  writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
}

// ---- identity records (written by hooks, which KNOW the session) ----------

export function recordSession({ sessionId, transcriptPath, cwd }) {
  if (!sessionId) return;
  writeJson(join(SESSIONS_DIR(), `${sessionId}.json`), {
    sessionId,
    transcriptPath: transcriptPath ?? null,
    cwd: cwd ?? null,
    updatedAt: new Date().toISOString(),
  });
}

export function sessionRecord(sessionId) {
  return sessionId ? readJson(join(SESSIONS_DIR(), `${sessionId}.json`)) : null;
}

function allRecords() {
  try {
    return readdirSync(SESSIONS_DIR())
      .filter((f) => f.endsWith('.json') && f !== 'pending-share.json')
      .map((f) => readJson(join(SESSIONS_DIR(), f)))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** The UserPromptSubmit hook saw the user type /tio-share: pin the identity. */
export function markPendingShare(sessionId, prompt) {
  writeJson(join(SESSIONS_DIR(), 'pending-share.json'), { sessionId, prompt, at: Date.now() });
}

export function pendingShare(maxAgeMs = 120_000) {
  const p = readJson(join(SESSIONS_DIR(), 'pending-share.json'));
  return p && Date.now() - p.at < maxAgeMs ? p : null;
}

/**
 * Which session invoked the share script? The script runs as a child of the
 * session (via the command's !`…` execution or a Bash call) and gets no
 * session id directly, so identity is resolved through layered evidence,
 * strongest first — and FAILS CLOSED (throws) rather than guessing, because
 * publishing the wrong conversation is the one unforgivable error here.
 *   1. the UserPromptSubmit hook's pending-share marker (it saw the raw
 *      /tio-share submission and recorded its own session id)
 *   2. CLAUDE_CODE_SESSION_ID / CLAUDE_SESSION_ID in the environment
 *   3. hook identity records for this cwd whose transcript mentions the
 *      tio-share command, freshest first
 *   4. a transcript scan of ~/.claude/projects for this cwd (same test)
 *   5. the single hook record for this cwd, if there is exactly one
 */
export function resolveIdentity(cwd) {
  const fromRecord = (rec, via) => ({
    sessionId: rec.sessionId,
    transcriptPath: rec.transcriptPath ?? findTranscript(rec.sessionId),
    cwd: rec.cwd ?? cwd,
    via,
  });

  const pending = pendingShare();
  if (pending?.sessionId) {
    const rec = sessionRecord(pending.sessionId);
    if (rec) return fromRecord(rec, 'pending-share marker');
    const tp = findTranscript(pending.sessionId);
    if (tp) return { sessionId: pending.sessionId, transcriptPath: tp, cwd, via: 'pending-share marker' };
  }

  const envId = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  if (envId) {
    const rec = sessionRecord(envId);
    if (rec) return fromRecord(rec, 'environment');
    const tp = findTranscript(envId);
    if (tp) return { sessionId: envId, transcriptPath: tp, cwd, via: 'environment' };
  }

  const mine = allRecords().filter((r) => r.cwd && samePath(r.cwd, cwd));
  const mentioning = mine
    .filter((r) => r.transcriptPath && tailMentions(r.transcriptPath, 'tio-share'))
    .sort((a, b) => mtime(b.transcriptPath) - mtime(a.transcriptPath));
  if (mentioning[0]) return fromRecord(mentioning[0], 'hook record + transcript scan');

  const scanned = scanTranscripts(cwd).filter((t) => tailMentions(t.path, 'tio-share'));
  if (scanned[0]) return { sessionId: scanned[0].sessionId, transcriptPath: scanned[0].path, cwd, via: 'transcript scan' };

  if (mine.length === 1) return fromRecord(mine[0], 'sole hook record for this cwd');

  throw new Error(
    'tio-share: cannot tell which Claude Code session this is. Run /tio-share from inside the session ' +
      '(not from a separate terminal), and make sure the tio-share plugin is enabled so its hooks can record the session.',
  );
}

function mtime(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Last ~128 KB of a file as text (the command invocation lives near the end). */
function tailMentions(path, needle) {
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - 128 * 1024);
    const buf = readFileSync(path).subarray(start).toString('utf8');
    return buf.includes(needle);
  } catch {
    return false;
  }
}

export function findTranscript(sessionId) {
  const root = join(homedir(), '.claude', 'projects');
  try {
    for (const dir of readdirSync(root)) {
      const p = join(root, dir, `${sessionId}.jsonl`);
      if (existsSync(p)) return p;
    }
  } catch {
    // No projects dir at all.
  }
  return null;
}

/** Every transcript whose recorded cwd is this one, freshest first. */
export function scanTranscripts(cwd) {
  const root = join(homedir(), '.claude', 'projects');
  const out = [];
  try {
    for (const dir of readdirSync(root)) {
      for (const file of readdirSync(join(root, dir))) {
        if (!file.endsWith('.jsonl')) continue;
        const full = join(root, dir, file);
        try {
          const head = readFileSync(full, 'utf8').slice(0, 8192);
          const firstCwd = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head)?.[1]?.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
          if (firstCwd && samePath(firstCwd, cwd)) {
            out.push({ sessionId: file.replace(/\.jsonl$/, ''), path: full, mtimeMs: mtime(full) });
          }
        } catch {
          // Unreadable file: not a candidate.
        }
      }
    }
  } catch {
    // No projects dir.
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// ---- transcript parsing (.jsonl -> bridge history-event vocabulary) ------
// The SAME event shapes the bridge emits during a session/load replay
// (user / delta / thought / tool), so the Hub's HistoryAssembler folds an
// upload exactly like a replay and the phone cannot tell the difference.

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
}

function toolEvent(part) {
  const input = part.input ?? {};
  const ev = { type: 'tool', toolCallId: String(part.id ?? ''), title: String(part.name ?? 'tool'), status: 'completed' };
  if (part.name === 'Edit' && typeof input.file_path === 'string') {
    ev.diffs = [{ path: input.file_path, oldText: capped(input.old_string), newText: capped(input.new_string) }];
  } else if (part.name === 'Write' && typeof input.file_path === 'string') {
    ev.diffs = [{ path: input.file_path, oldText: '', newText: capped(input.content) }];
  } else {
    const brief = capped(JSON.stringify(input));
    if (brief && brief !== '{}') ev.text = brief;
  }
  return ev;
}

export function parseTranscript(path) {
  const events = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // a torn tail line must not sink the whole upload
    }
    if (rec.type === 'user' && !rec.isMeta) {
      const content = rec.message?.content;
      const text = textOf(content);
      // Slash-command invocations and this command's own expansion are not
      // conversation: the transcript records them as user entries wrapped in
      // <command-…> tags / containing the share script path.
      if (text && !text.includes('<command-name>') && !text.includes('<command-message>') && !text.includes('scripts/share.mjs')) {
        events.push({ type: 'user', text });
      }
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === 'tool_result') {
            const t = toolResultText(part.content);
            if (t) events.push({ type: 'tool', toolCallId: String(part.tool_use_id ?? ''), text: capped(t) });
          }
        }
      }
    } else if (rec.type === 'assistant') {
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part?.type === 'text' && part.text) events.push({ type: 'delta', text: part.text });
        else if (part?.type === 'thinking' && part.thinking) events.push({ type: 'thought', text: part.thinking });
        else if (part?.type === 'tool_use' && part.id) events.push(toolEvent(part));
      }
    }
  }
  return events;
}

// ---- Hub client -------------------------------------------------------------

export function hubBase() {
  const hubUrl = process.env.HUB_URL || 'https://tio-ai-hub.fly.dev';
  const u = new URL(hubUrl);
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  if (u.protocol === 'http:' && !local) {
    throw new Error(`tio-share: refusing a plaintext HUB_URL (${hubUrl}) — use https, or localhost for a local Hub`);
  }
  return hubUrl.replace(/\/+$/, '');
}

export function hostKey() {
  try {
    return readFileSync(HOST_KEY_FILE(), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export async function hubPost(path, body) {
  const key = hostKey();
  if (!key) {
    throw new Error(
      'tio-share: no host key found — link this machine first with `tio-code login` ' +
        '(approve the code in Tio-bot), then share again.',
    );
  }
  const res = await fetch(`${hubBase()}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`tio-share: the Hub answered ${res.status}: ${data.error ?? 'unknown error'}`);
  return data;
}

// ---- shares file (same contract the bridge reads) ---------------------------

export function loadShares() {
  const parsed = readJson(SHARES_FILE());
  const list = Array.isArray(parsed) ? parsed : parsed?.sessions;
  return Array.isArray(list) ? list.filter((s) => s && typeof s.claudeSessionId === 'string') : [];
}

export function saveShares(list) {
  writeJson(SHARES_FILE(), { version: 1, sessions: list });
}

export function isShared(sessionId) {
  return loadShares().some((s) => s.claudeSessionId === sessionId);
}

// ---- upload ------------------------------------------------------------------

export async function uploadSession(identity, name) {
  const st = statSync(identity.transcriptPath);
  const events = parseTranscript(identity.transcriptPath);
  const data = await hubPost('/api/v1/code/share', {
    claude_session_id: identity.sessionId,
    project_path: identity.cwd,
    name: name ?? '',
    source_mtime: st.mtime.toISOString(),
    events,
  });
  markUploaded(identity.sessionId, st.mtimeMs);
  return data; // { session_id, name, scoped }
}

// ---- upload freshness gate (Stop / prompt hooks) -----------------------------

function state() {
  return readJson(STATE_FILE()) ?? { uploads: {} };
}

export function uploadedMtime(sessionId) {
  return state().uploads?.[sessionId]?.mtimeMs ?? 0;
}

export function markUploaded(sessionId, mtimeMs) {
  const s = state();
  s.uploads = s.uploads ?? {};
  s.uploads[sessionId] = { mtimeMs, at: new Date().toISOString() };
  writeJson(STATE_FILE(), s);
}

/** Re-uploads a shared session when its transcript moved since the last one. */
export async function refreshUploadIfShared(sessionId) {
  if (!isShared(sessionId)) return false;
  const rec = sessionRecord(sessionId);
  const transcriptPath = rec?.transcriptPath ?? findTranscript(sessionId);
  if (!transcriptPath) return false;
  if (statSync(transcriptPath).mtimeMs <= uploadedMtime(sessionId)) return false;
  const share = loadShares().find((s) => s.claudeSessionId === sessionId);
  await uploadSession(
    { sessionId, transcriptPath, cwd: rec?.cwd ?? share?.projectPath ?? process.cwd() },
    share?.name ?? '',
  );
  return true;
}

// ---- the scoped bridge --------------------------------------------------------

export function tioCodeInstalled() {
  const r = spawnSync('tio-code', ['version'], {
    shell: process.platform === 'win32',
    encoding: 'utf8',
    timeout: 15_000,
  });
  return r.status === 0 ? String(r.stdout).trim() : null;
}

function scopedBridgeAlive() {
  try {
    const pid = Number(readFileSync(SCOPED_PID_FILE(), 'utf8').trim());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts `tio-code serve --scoped` detached (unless one is already running).
 * Returns 'already' | 'started'. Throws with install instructions when the
 * global tio-code command is missing.
 */
export async function ensureBridge() {
  // View-only mode never needs the bridge at all — skip before any check.
  if (process.env.TIO_SHARE_NO_BRIDGE === '1') return 'skipped';
  if (!tioCodeInstalled()) {
    throw new Error(
      'tio-share: the `tio-code` command is not installed. Install the bridge once with:\n' +
        '  npm install -g tio-code\n' +
        'then run `tio-code login` to link this machine, and share again.',
    );
  }
  if (scopedBridgeAlive()) return 'already';
  const child = spawn('tio-code', ['serve', '--scoped'], {
    detached: true,
    stdio: 'ignore',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  child.unref();
  // The bridge writes its pidfile as it starts; give it a moment to appear
  // (or to die trying — e.g. no host key — in which case we say so).
  for (let i = 0; i < 30 && !scopedBridgeAlive(); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return scopedBridgeAlive() ? 'started' : 'failed';
}
