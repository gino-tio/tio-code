#!/usr/bin/env node
// One-time local setup for the tio-share plugin:
//   node <plugin>/scripts/install.mjs
//
// Plugin commands are namespaced (/tio-share:tio-share). The owner asked
// for the bare spelling /tio-share {name}, which only a USER command can
// provide — so this writes two tiny shim commands into ~/.claude/commands
// that call this plugin's scripts by absolute path. It also checks the two
// prerequisites (Node-side: the global tio-code bridge, and the host key)
// and prints exactly what is missing instead of failing silently later.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_KEY_FILE, tioCodeInstalled } from './lib.mjs';

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const commandsDir = join(homedir(), '.claude', 'commands');
mkdirSync(commandsDir, { recursive: true });

const shim = (script, extra) => `---
description: ${extra.description}
${extra.hint ? `argument-hint: ${extra.hint}\n` : ''}allowed-tools: Bash
---

Run this and report the output verbatim, including any error:

!\`node "${join(pluginRoot, 'scripts', script)}"${extra.args ? ' $ARGUMENTS' : ''}\`
`;

writeFileSync(
  join(commandsDir, 'tio-share.md'),
  shim('share.mjs', { description: 'Share THIS Claude Code session to Tio-bot under a name', hint: '[name]', args: true }),
);
writeFileSync(
  join(commandsDir, 'tio-unshare.md'),
  shim('unshare.mjs', { description: 'Stop sharing THIS Claude Code session to Tio-bot' }),
);
console.log(`Wrote ${join(commandsDir, 'tio-share.md')} and tio-unshare.md — /tio-share {name} is now available (restart Claude Code to pick the commands up).`);

const version = tioCodeInstalled();
if (version) {
  console.log(`tio-code bridge: installed (version ${version}).`);
} else {
  console.log('tio-code bridge: NOT installed. Install it once with:  npm install -g tio-code');
}
if (existsSync(HOST_KEY_FILE())) {
  console.log('Host key: present (~/.tio-hub/host-key) — this machine is linked.');
} else {
  console.log('Host key: missing. Link this machine once with:  tio-code login   (approve the code in Tio-bot)');
}
