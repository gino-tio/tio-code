---
description: Share THIS Claude Code session to Tio-bot under a name, with scoped remote control
argument-hint: [name]
allowed-tools: Bash
---

Share this session to Tio-bot by running the share script. Its output is the result — report it to the user verbatim, including any error (do not retry with a different session, and do not invent a name if none was given):

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/share.mjs" $ARGUMENTS`

If the line above produced no output at all, run the same script through Bash instead: `node "${CLAUDE_PLUGIN_ROOT}/scripts/share.mjs" $ARGUMENTS`.
