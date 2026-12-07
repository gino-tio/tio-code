#!/usr/bin/env node
// /tio-share {name}: publish THIS session to Tio-bot and start scoped
// remote control for it. Run by the command's !`…` execution (or by Claude
// via Bash) with the share name as arguments. Nothing before this moment
// has left the machine: the hooks only kept identity records locally.
import { ensureBridge, loadShares, resolveIdentity, saveShares, uploadSession } from './lib.mjs';

const name = process.argv.slice(2).join(' ').trim();

try {
  const identity = resolveIdentity(process.cwd());
  const data = await uploadSession(identity, name);
  const displayName = data.name || name || identity.sessionId;
  // Join the share list the scoped bridge serves (replace any older entry).
  const list = loadShares().filter((s) => s.claudeSessionId !== identity.sessionId);
  list.push({
    claudeSessionId: identity.sessionId,
    registryId: data.session_id,
    projectPath: identity.cwd,
    name: displayName,
  });
  saveShares(list);
  const bridge = await ensureBridge();
  console.log(`Shared to Tio-bot as "${displayName}".`);
  console.log(
    bridge === 'already'
      ? 'The scoped bridge is already running — this session can now be viewed and driven from Tio-bot.'
      : bridge === 'started'
        ? 'The scoped bridge was started for the shared session(s) — this session can now be viewed and driven from Tio-bot.'
        : bridge === 'skipped'
          ? 'Bridge start skipped (TIO_SHARE_NO_BRIDGE=1): the session is published for viewing; phone control needs the bridge.'
          : 'Warning: the scoped bridge did not come up — the session is published for viewing, but phone control needs `tio-code serve --scoped` running.',
  );
} catch (err) {
  console.error(String(err?.message ?? err));
  process.exit(1);
}
