import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { evidenceReader } from '../skills/history-research/scripts/store/evidence-reader.js';
import { importDirectory } from '../src/trace.mjs';

test('workflow evidence needs the owning transcript even on direct reference lookup', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'obelisk-workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  using db = new DatabaseSync(':memory:');
  const owner = {
    type: 'user',
    sessionId: 'demo',
    cwd: root,
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect.' },
        { type: 'tool_result', tool_use_id: 'call', content: 'Verified.' },
      ],
    },
  };
  writeFileSync(join(root, 'demo.jsonl'), JSON.stringify(owner) + '\n');
  for (const folder of ['project', 'shadow']) {
    const dir = join(root, folder === 'project' ? '' : folder, 'demo', 'workflows');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'step.json'), JSON.stringify({ runId: folder, result: { label: folder } }));
  }
  importDirectory(db, root, 'claude');
  const reader = evidenceReader(db, root, false);
  const session = [...reader.forSession('claude', 'demo')];
  assert.equal(session.length, 2);
  const [prompt, workflow] = session;
  const fields = reader.fields({ ...prompt, workspace: root });
  assert.equal(fields[1].speaker, 'tool');
  assert.deepEqual(fields[1].path, ['message', 'content', 1, 'content']);
  assert.equal(reader.fields({ ...workflow, workspace: root })[0].text, 'project');

  // Matching session ID and project metadata do not prove the other file
  // belongs here. The shadow segment has no adjacent demo.jsonl.
  const shadow = db
    .prepare("SELECT segment,stable_ref FROM workflow_refs WHERE segment LIKE 'shadow/%'")
    .get();
  assert.ok(shadow);
  assert.throws(
    () => reader.fields({ ...workflow, ...shadow, workspace: root }),
    /outside the verified logical snapshot/,
  );
});
