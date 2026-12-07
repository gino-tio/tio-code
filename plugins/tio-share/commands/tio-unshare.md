---
description: Stop sharing THIS Claude Code session to Tio-bot
allowed-tools: Bash
---

Stop sharing this session to Tio-bot by running the unshare script. Report its output to the user verbatim, including any error:

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/unshare.mjs"`

If the line above produced no output at all, run the same script through Bash instead: `node "${CLAUDE_PLUGIN_ROOT}/scripts/unshare.mjs"`.
