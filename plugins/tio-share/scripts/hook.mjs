#!/usr/bin/env node
// Tio-share plugin hooks — one entry point, event name as argv[2]:
//   session-start   record this session's identity (id + transcript + cwd)
//   prompt-submit   same, plus: pin a pending-share marker when the prompt
//                   IS a /tio-share invocation, and refresh the upload of an
//                   already-shared session (the previous turn is fully
//                   flushed to the transcript by now — at Stop time it may
//                   still lag, per the Claude Code hooks reference)
//   stop            refresh the upload of an already-shared session
//   session-end     unpublish + unlist an already-shared session
//
// A hook must never break or block the user's session: every path exits 0
// and prints no decision output; failures are silent by design (the share
// commands surface errors interactively instead).
import { hubPost, isShared, loadShares, markPendingShare, recordSession, refreshUploadIfShared, saveShares } from './lib.mjs';

const event = process.argv[2] ?? '';
let input = {};
try {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  input = JSON.parse(raw || '{}');
} catch {
  process.exit(0);
}

const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
try {
  if (sessionId) {
    recordSession({ sessionId, transcriptPath: input.transcript_path, cwd: input.cwd });
  }
  switch (event) {
    case 'prompt-submit': {
      const prompt = typeof input.prompt === 'string' ? input.prompt : '';
      if (/^\s*\/(tio-share|tio-share:tio-share|tio-unshare|tio-share:tio-unshare)\b/.test(prompt) && sessionId) {
        markPendingShare(sessionId, prompt);
      }
      if (sessionId) await refreshUploadIfShared(sessionId).catch(() => {});
      break;
    }
    case 'stop': {
      if (sessionId) await refreshUploadIfShared(sessionId).catch(() => {});
      break;
    }
    case 'session-end': {
      if (sessionId && isShared(sessionId)) {
        await hubPost('/api/v1/code/share/unpublish', { claude_session_id: sessionId }).catch(() => {});
        saveShares(loadShares().filter((s) => s.claudeSessionId !== sessionId));
      }
      break;
    }
    default:
      break; // session-start: the identity record above is the whole job
  }
} catch {
  // Silent: see the header note.
}
process.exit(0);
