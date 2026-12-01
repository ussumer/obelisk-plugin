import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDirectory } from '../src/trace.mjs';
import { evidence } from '../.test-build/test/support/previous-api/evidence.js';

test('session discovery preserves exact-ID precedence, project scope and bounded literal fragments', t => {
  const root=mkdtempSync(join(tmpdir(),'session-catalog-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  for (const source of ['penguin','codex']) {
    const dir=join(root,source);
    mkdirSync(dir);
    const shared='abc';
    const sessions=source==='penguin' ? [shared,'xabc','wild%_1',...Array.from({length:12},(_,i)=>'fragment-'+i)] : [shared];
    for (const [i,id] of sessions.entries()) {
      const timestamp=new Date(Date.UTC(2026,10,i+1)).toISOString();
      const payload=source==='penguin' ? {session_id:id,workspace:'/demo'} : {id,cwd:'/other',git:{branch:'main'}};
      writeFileSync(join(dir,id+'.jsonl'),JSON.stringify({timestamp,type:'session_meta',payload})+'\n');
    }
    importDirectory(db,dir,source);
  }
  const api=evidence(db);
  assert.deepEqual(api.sessions('abc').map(r=>r.source),['codex','penguin']);
  assert.deepEqual(api.sessions({source:'penguin',sessionId:'abc'}).map(r=>r.id),['abc']);
  assert.deepEqual(api.sessions({sessions:['%_','abc'],branch:'main'}).map(r=>r.source),['codex']);
  assert.deepEqual(api.sessions('%_').map(r=>r.id),['wild%_1']);
  assert.equal(api.sessions({sessionId:'fragment-',limit:20}).length,10);
  assert.equal(api.sessions({source:'penguin',before:'2026-11-02T08:00:00+08:00'}).length,1);
  assert.equal(api.sessions({branch:'main',projectPath:'/other'})[0].message_count,0);
  const overview=api.overview({projectPath:'/demo',projectLimit:1,limit:0});
  assert.equal(overview.totals.sessions,16);
  assert.equal(overview.totals.projects,2);
  assert.equal(overview.projects.length,1);
  assert.equal(overview.current_project.session_total,15);
  assert.deepEqual(overview.current_project.sessions,[]);
  assert.equal(api.overview({projectPath:'/unknown'}).current_project,null);
});
