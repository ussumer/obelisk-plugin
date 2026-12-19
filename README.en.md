# Obelisk

[简体中文](README.md) · [Changelog](CHANGELOG.md)

Obelisk helps a PenguinHarness agent trace an engineering decision back to its original messages, commands and tool output. It searches the current workspace's Penguin, Claude Code, Codex and DeepSeek Harness sessions.

## Install

Use Node.js 24.x from 24.14.0, or Node.js 26.13.0 or later. The installer is tested with PenguinHarness 0.2.20.

1. Start with the local `penguin-harness-obelisk-0.3.0.tgz` archive. To build it from source, run `npm ci` and then `npm pack` in the repository root.
2. Extract the archive into a new empty directory on the host. Run `penguin plugin install /absolute/path/to/package` with the extracted `package` directory.
3. Open Plugins, select Obelisk and install it on the target agent. When upgrading, update the agent's copy too. Start a new session in the original workspace.

**Upgrading from 0.2** — Back up any history you need to keep. The first full workspace sync upgrades the local index. To try the new SQL on an untracked archive, run `node trace.mjs migrate copy.sqlite` on a writable SQLite backup. Keep frozen snapshots intact. Use `messages.text` and the normalized `messages.role` in custom queries. Use `fts()` for full-text search. [Migration notes](CHANGELOG.md#030)

## First query

Use the card's Quick Start to review the latest user request from up to three sessions. It includes dates, sources, session IDs and original references. No model configuration is needed.

For a focused investigation, ask the agent:

> Use history-research to find why we kept SQLite. Cite the decision, the test command and the failed assertion.

To run the same examples directly, set `SKILL_DIR` to the absolute path of the installed `skills/history-research` directory and run these commands from the workspace root.

```sh
node "$SKILL_DIR/scripts/query.mjs" "$SKILL_DIR/examples/recent.mjs"
node "$SKILL_DIR/scripts/query.mjs" "$SKILL_DIR/examples/research.mjs" -- "Why did we keep SQLite?"
```

If the list is empty, check the workspace path and the returned `scans`. A missing source directory is expected for tools you do not use. A read failure means coverage may be incomplete. The current Penguin session is excluded when the host identifies it. Undated requests sort last.

## What runs on your machine

- A Node.js prompt hook syncs the current Penguin trace. The Skill scans local log directories, including directories outside the project, and imports records attributed to this workspace.
- Local SQLite indexes retain original content, including tool inputs and outputs. The default data directory is `~/.local/share/penguin-obelisk`. Override it with `OBELISK_DATA_HOME`. An explicitly supplied archive grants access to the entire archive.
- The plugin makes no model calls during ordinary retrieval. Results are returned to the requesting agent. Only run trusted JavaScript queries. The read-only database interface does not make untrusted scripts safe.
- Experimental Graph View tracks changes and dependencies. Explicit model-backed extraction, updates and synthesis can send history excerpts to the configured endpoint. The quick start leaves this off.

## Verification from source

Run `npm test` for regressions and `npm run test:package` for an isolated install and retrieval test. Run `python -B eval/verify.py` to verify archived evaluation receipts. Those scores describe an earlier retrieval policy on development examples.

[Skill reference](skills/history-research/SKILL.md) · [Repository](https://github.com/ussumer/obelisk-plugin) · [MIT license](LICENSE)
