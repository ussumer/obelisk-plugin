// Revalidate the original provider messages with the shipped graph publisher, without network.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
const [work,runner]=process.argv.slice(2), files=join(work,'audit'), history=join(work,'frozen/history.sqlite');
const moduleAt=name=>import(pathToFileURL(join(dirname(runner),'graph',name+'.js')));
const {graphMain}=await moduleAt('cli'),{combinedRecipe,systemPrompt}=await moduleAt('extractor');
const recorded=JSON.parse(readFileSync(join(work,'build.json')));
const requests=readdirSync(files).filter(n=>/^build-\d+\.request\.json$/.test(n)).sort();
const root=mkdtempSync(join(tmpdir(),'mab-replay-'));
try{
  const graph=join(root,'graph.sqlite'),args=['--history',history,'--graph',graph];let next=0;
  await graphMain('build',args);
  const adapter={recipe:combinedRecipe,async run(packet){
    const name=requests[next++],base=join(files,name.slice(0,-13));
    const req=JSON.parse(readFileSync(join(files,name))).body;
    assert.deepEqual(req.messages,[{role:'system',content:systemPrompt(packet.build)},{role:'user',content:JSON.stringify(packet)}]);
    const res=JSON.parse(readFileSync(base+'.response.json'));
    if(res.http!==200)throw Error('Extraction endpoint HTTP '+res.http);
    const data=JSON.parse(res.body),c=data.choices[0];
    return {raw:c.message.content,model:data.model,finish:c.finish_reason,usage:data.usage};
  }};
  let error;
  try{await graphMain('extract',[...args,'--max-calls','128'],adapter);}
  catch(e){error=e;}
  assert.equal(next,requests.length);
  if(recorded.m2.code===0){if(error)throw error;await graphMain('crystal',['sync',...args]);}
  else {assert.ok(error);assert.ok(recorded.m2.stderr.includes(error.message));}
  const ref=new DatabaseSync(join(work,'frozen/graph.sqlite'),{readOnly:true}),db=new DatabaseSync(graph,{readOnly:true});
  for(const table of ['evidence','claim_version','support','mention','graph_relation','extraction_state','extraction_cache','crystal_version']){
    if(!ref.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table))continue;
    const query='SELECT * FROM '+table+' ORDER BY 1,2';
    assert.deepEqual(db.prepare(query).all(),ref.prepare(query).all());
  }
  assert.deepEqual(db.prepare('SELECT key,input,model,raw_output,usage,error FROM extraction_attempt ORDER BY id').all(),
    ref.prepare('SELECT key,input,model,raw_output,usage,error FROM extraction_attempt ORDER BY id').all());
  db.close();ref.close();console.log('Verified '+next+' recorded build calls and published tables; zero provider calls.');
}finally{rmSync(root,{recursive:true,force:true});}
