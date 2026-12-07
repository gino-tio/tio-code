// Tio-share plugin tests: fixture HOME + stub Hub HTTP server, real
// subprocesses for the scripts, direct imports for the library.
// Run: node test/run.mjs   (exit 0 = all checks pass)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)));
const SID = '33333333-3333-4333-8333-333333333333';
let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${name} — ${err.message}`);
  }
};

// ---- fixture ---------------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), 'tio-share-plugin-'));
const home = join(root, 'home');
const proj = join(root, 'proj');
mkdirSync(proj, { recursive: true });
const flat = join(home, '.claude', 'projects', '-proj');
mkdirSync(flat, { recursive: true });
mkdirSync(join(home, '.tio-hub', 'plugin-sessions'), { recursive: true });
writeFileSync(join(home, '.tio-hub', 'host-key'), 'test-host-key\n');

const records = [
  { type: 'user', sessionId: SID, cwd: proj, message: { role: 'user', content: 'please fix the parser' } },
  { type: 'assistant', sessionId: SID, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'looking at the parser' },
    { type: 'text', text: 'On it. ' },
    { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: '/proj/a.ts', old_string: 'old', new_string: 'new' } },
  ] } },
  { type: 'user', sessionId: SID, message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'edit applied' }] },
  ] } },
  { type: 'assistant', sessionId: SID, message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] } },
  // A slash-command invocation record + this command's own expansion: both
  // must be skipped by the parser.
  { type: 'user', sessionId: SID, message: { role: 'user', content: '<command-name>/tio-share</command-name><command-args>Shared One</command-args>' } },
  { type: 'user', sessionId: SID, isMeta: true, message: { role: 'user', content: 'meta noise' } },
];
const transcript = join(flat, `${SID}.jsonl`);
writeFileSync(transcript, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
// Identity record, as the SessionStart hook would have written it.
writeFileSync(join(home, '.tio-hub', 'plugin-sessions', `${SID}.json`),
  JSON.stringify({ sessionId: SID, transcriptPath: transcript, cwd: proj, updatedAt: new Date().toISOString() }));

// ---- stub Hub ----------------------------------------------------------------
const calls = [];
const http = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/v1/code/share') res.end(JSON.stringify({ session_id: 'reg-123', name: 'Shared One', scoped: true }));
    else if (req.url === '/api/v1/code/share/unpublish') res.end(JSON.stringify({ ok: true }));
    else { res.statusCode = 404; res.end('{}'); }
  });
});
await new Promise((r) => http.listen(0, '127.0.0.1', r));
const hub = `http://127.0.0.1:${http.address().port}`;

const env = { ...process.env, HOME: home, HUB_URL: hub, TIO_SHARE_NO_BRIDGE: '1' };
// Async spawn: the stub Hub lives in THIS process, so a blocking spawnSync
// would deadlock the child's fetch against our own event loop.
const run = (script, args, extraEnv = {}, stdin = '') =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(PLUGIN, 'scripts', script), ...args], {
      cwd: proj, env: { ...env, ...extraEnv },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ status: null, stdout: out, stderr: err + String(e) }));
    child.on('exit', (code) => resolve({ status: code, stdout: out, stderr: err }));
    const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 30_000);
    killer.unref();
    child.stdin.end(stdin);
  });

// ---- library-level checks ------------------------------------------------------
// In-process imports resolve state from THIS process's HOME: point it at the
// fixture before importing (subprocess runs get HOME from their env instead).
process.env.HOME = home;
const lib = await import(join(PLUGIN, 'scripts', 'lib.mjs'));
await check('parseTranscript maps records to bridge events and skips command/meta noise', () => {
  const events = lib.parseTranscript(transcript);
  assert.deepEqual(events, [
    { type: 'user', text: 'please fix the parser' },
    { type: 'thought', text: 'looking at the parser' },
    { type: 'delta', text: 'On it. ' },
    { type: 'tool', toolCallId: 'tu1', title: 'Edit', status: 'completed', diffs: [{ path: '/proj/a.ts', oldText: 'old', newText: 'new' }] },
    { type: 'tool', toolCallId: 'tu1', text: 'edit applied' },
    { type: 'delta', text: 'Fixed.' },
  ]);
});
await check('resolveIdentity finds the session from its hook record for this cwd', () => {
  const id = lib.resolveIdentity(proj);
  assert.equal(id.sessionId, SID);
  assert.equal(id.transcriptPath, transcript);
});
await check('resolveIdentity fails closed for an unknown cwd', () => {
  assert.throws(() => lib.resolveIdentity(join(root, 'elsewhere')), /cannot tell which Claude Code session/);
});

// ---- share flow (subprocess) ---------------------------------------------------
const share = await run('share.mjs', ['Shared', 'One']);
await check('share.mjs exits 0 and reports the share name', () => {
  assert.equal(share.status, 0, share.stderr);
  assert.match(share.stdout, /Shared to Tio-bot as "Shared One"/);
  assert.match(share.stdout, /published for viewing/); // TIO_SHARE_NO_BRIDGE=1 path
});
await check('the Hub received the parsed events, the name, and the host key', () => {
  const call = calls.find((c) => c.url === '/api/v1/code/share');
  assert.ok(call);
  assert.equal(call.auth, 'Bearer test-host-key');
  assert.equal(call.body.claude_session_id, SID);
  assert.equal(call.body.project_path, proj);
  assert.equal(call.body.name, 'Shared One');
  assert.equal(call.body.events.length, 6);
  assert.ok(call.body.source_mtime);
});
await check('the share list now carries the session with its registry id', () => {
  const list = JSON.parse(readFileSync(join(home, '.tio-hub', 'shared-sessions.json'), 'utf8'));
  assert.deepEqual(list.sessions, [{ claudeSessionId: SID, registryId: 'reg-123', projectPath: proj, name: 'Shared One' }]);
});

// ---- hooks ---------------------------------------------------------------------
const before = calls.filter((c) => c.url === '/api/v1/code/share').length;
const stop1 = await run('hook.mjs', ['stop'], {}, JSON.stringify({ session_id: SID, transcript_path: transcript, cwd: proj, hook_event_name: 'Stop' }));
await check('Stop hook exits 0 and does NOT re-upload an unchanged transcript (mtime gate)', () => {
  assert.equal(stop1.status, 0);
  assert.equal(calls.filter((c) => c.url === '/api/v1/code/share').length, before);
});
// Advance the transcript: a new turn lands, mtime moves.
writeFileSync(transcript, `${readFileSync(transcript, 'utf8')}${JSON.stringify({ type: 'assistant', sessionId: SID, message: { role: 'assistant', content: [{ type: 'text', text: 'More.' }] } })}\n`);
const later = new Date(Date.now() + 5000);
utimesSync(transcript, later, later);
const stop2 = await run('hook.mjs', ['stop'], {}, JSON.stringify({ session_id: SID, transcript_path: transcript, cwd: proj, hook_event_name: 'Stop' }));
await check('Stop hook re-uploads once the transcript moved', () => {
  assert.equal(stop2.status, 0);
  const uploads = calls.filter((c) => c.url === '/api/v1/code/share');
  assert.equal(uploads.length, before + 1);
  assert.match(JSON.stringify(uploads[uploads.length - 1].body.events), /More\./);
});
const end = await run('hook.mjs', ['session-end'], {}, JSON.stringify({ session_id: SID, transcript_path: transcript, cwd: proj, hook_event_name: 'SessionEnd', reason: 'other' }));
await check('SessionEnd hook unpublishes and empties the share list', () => {
  assert.equal(end.status, 0);
  assert.ok(calls.some((c) => c.url === '/api/v1/code/share/unpublish' && c.body.claude_session_id === SID));
  const list = JSON.parse(readFileSync(join(home, '.tio-hub', 'shared-sessions.json'), 'utf8'));
  assert.deepEqual(list.sessions, []);
});

// ---- unshare flow ----------------------------------------------------------------
const share2 = await run('share.mjs', ['Again']);
assert.equal(share2.status, 0, share2.stderr);
const un = await run('unshare.mjs', []);
await check('unshare.mjs unpublishes via the Hub and clears the list entry', () => {
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /no longer appears in Tio-bot/);
  const list = JSON.parse(readFileSync(join(home, '.tio-hub', 'shared-sessions.json'), 'utf8'));
  assert.deepEqual(list.sessions, []);
});

// ---- missing bridge is a clear, actionable error ----------------------------------
const noBridge = await run('share.mjs', ['X'], { PATH: '/nonexistent', TIO_SHARE_NO_BRIDGE: '' });
await check('share without tio-code on PATH fails with the npm install instructions', () => {
  assert.equal(noBridge.status, 1);
  assert.match(noBridge.stdout + noBridge.stderr, /npm install -g tio-code/);
});

http.close();
console.log(failures === 0 ? '\nPLUGIN TESTS: ALL PASS' : `\nPLUGIN TESTS: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
