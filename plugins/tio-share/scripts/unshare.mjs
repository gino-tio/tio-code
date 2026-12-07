#!/usr/bin/env node
// /tio-unshare: stop sharing THIS session. The Hub unpublishes it (it leaves
// the phone's list; the registry row and history cache stay), and it leaves
// the local share list — if that empties the list, the scoped bridge exits
// on its own within a couple of seconds.
import { hubPost, isShared, loadShares, resolveIdentity, saveShares } from './lib.mjs';

try {
  const identity = resolveIdentity(process.cwd());
  if (isShared(identity.sessionId)) {
    await hubPost('/api/v1/code/share/unpublish', { claude_session_id: identity.sessionId });
    saveShares(loadShares().filter((s) => s.claudeSessionId !== identity.sessionId));
    console.log('Unshared: this session no longer appears in Tio-bot.');
  } else {
    console.log('This session was not shared — nothing to do.');
  }
} catch (err) {
  console.error(String(err?.message ?? err));
  process.exit(1);
}
