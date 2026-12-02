// Revalidate each archived packet with the exact evidence and known IDs that its model saw.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validate } from '../../skills/history-research/scripts/graph/validate.js';

const [audit] = process.argv.slice(2);
if (!audit) throw Error('Expected the audit directory from the 0016 evidence archive');
const packets = 57;
let proposed = 0;
const accepted = {};
for (let i = 1; i <= packets; i++) {
  const base = join(audit, 'build-' + String(i).padStart(3, '0'));
  const body = suffix => JSON.parse(readFileSync(base + suffix, 'utf8')).body;
  const request = body('.request.json');
  const raw = JSON.parse(body('.response.json')).choices[0].message.content;
  const draft = JSON.parse(raw);
  const graph = validate(raw, JSON.parse(request.messages[1].content));
  proposed += draft.relations.length + draft.dependencies.length;
  for (const edge of graph.edges) accepted[edge.type] = (accepted[edge.type] ?? 0) + 1;
}
console.log(JSON.stringify({ packets, proposed, accepted }));
