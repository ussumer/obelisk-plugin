# Changelog

## 0.3.2

- Prefix the card, hook and Skill contribution IDs with `penguin-harness-obelisk.` as required by RFC-0003.
- Keep the Skill description on one English line and move the Chinese guidance into the body.

## 0.3.1

- The prompt hook, history queries and Graph View now resolve workspace paths the same way as the transcript importer. This fixes missing history when Windows uses a short path such as `RUNNER~1`.
- Update the agent's copy of the plugin and start a new session. The next workspace query indexes available logs under the resolved path. Existing archives remain on disk.

## 0.3.0

- Graph View now distinguishes a fresh workspace from a missing graph. Chinese questions can recover linked evidence after an exact search misses. Complete `raw()` reads count toward topic coverage, while previews stay uncounted.
- Multi-hop results load witnesses for the requested page. Evidence pages and extraction packets avoid repeated full-record processing.
- Run trusted JavaScript query bodies with `node trace.mjs --query review.js`. Use `return search("SQLite")` directly, or combine session, message, tool and workflow helpers. Existing `.mjs` exports still work.

- Queries can read visible messages, tool calls, approvals, results, subagents and workflows directly. Tool outputs marked as user messages by a harness now appear as `role = 'tool'` in the message view and research example.
- `messages.text` separates prose from tool arguments. Calls without prose have null text. Use `search_text` for the indexed content and the tool views' `path` to locate a block in the original record.
- History schema 5 separates common record metadata, transcript fields and Codex mirror matching. It keeps native message IDs, parent IDs and working directories when available. Each Claude workflow version stores one final state per agent. The original snapshot retains the full progress log.
- Session titles and visible counts, message and parent UUIDs, recorded summaries and per-message usage now support common Obelisk queries. Join sessions by both source and ID. Tool results expose `tool_use_id` and `message_uuid`.
- **SQL change** — `messages` is a view with `text`, `role`, `native_role` and `stable_ref`. Replace `messages MATCH ?` with the Skill's `fts()` or use `messages_fts` for the underlying index. Replace `records.call_id` with `tool_calls` and join results on `tool_results.tool_call_id = tool_calls.id`.
- Original bytes and coordinates live in `raw_records`. Existing references, ingest order and Graph View bindings survive migration. The first full workspace sync or import upgrades the index in a transaction. Prompt hooks defer the upgrade.
- Back up the database before upgrading. For an untracked archive, run `node trace.mjs migrate copy.sqlite` on a writable backup to use the new views. Frozen snapshots still support the original retrieval primitives. Keep the old database if you need to roll back to 0.2.

## 0.2.0

- Added a bilingual PenguinHarness card, theme-aware and full-colour icons, and a local quick start for reviewing recent requests with source references.
- Added opt-in Graph View for following changes and dependencies back to original evidence. Model-backed operations require explicit configuration and a call budget.
- Improved Chinese retrieval, tool attribution in inherited DeepSeek Harness sessions, and handling of rewritten compressed logs.
- Added an installation test that runs the packaged hook and retrieves its evidence through the installed Skill.

When upgrading, update Obelisk on the target agent as well as in the plugin library. The Skill is still named `history-research`. Existing local archives remain in place.
