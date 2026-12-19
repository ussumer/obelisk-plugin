# Test data

- `penguin/` contains the local import and citation example used by the quick start.
- [trace-bytes.jsonl](trace-bytes.jsonl) comes from the [PenguinHarness trace fixture](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/test/fixtures/trace-bytes.jsonl). Its original bytes are preserved. See the [upstream Apache 2.0 license](PenguinHarness-LICENSE).
- `graph/history.json` and `graph/baseline-evidence.tar.gz` exercise incremental updates and frozen snapshots. The deterministic proposal adapter lives in [test support](../support/graph/proposals.mjs).
- `graph/v5-frozen.tar.gz` and `graph/dsflash.json` exercise compatibility with older graph data and recorded extraction responses.
- `mab-facts.jsonl.gz` contains the 455 numbered facts and session header from the MemoryAgentBench packet test. It excludes the rest of the original experiment archive.

These files are for offline tests and are excluded from the plugin package.
