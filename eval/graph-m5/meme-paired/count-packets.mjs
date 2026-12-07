import { DatabaseSync } from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
// Count production evidence units under the two packet budgets; no inference.
const root=process.argv[2],lib=dirname(process.env.MEME_RUNNER);
const {evidenceUnits}=await import(pathToFileURL(join(lib,'graph/packet.js')));
const {hash,recipe,inputBytes}=await import(pathToFileURL(join(lib,'graph/extractor.js')));
const out=[];
for(const variant of ['nofiller','filler32k'])for(const id of readdirSync(join(root,variant))){
 const m=JSON.parse(readFileSync(join(root,variant,id,'meta.json')));
 const h=new DatabaseSync(m.history,{readOnly:true}),g=new DatabaseSync(m.graph,{readOnly:true});
 const st=g.prepare('select * from graph_state').get();
 const head={workspace:hash(st.workspace),generation:st.archive_generation,H:st.processed_seq,build:recipe,evidence:[],known:[]};
 const units=[...evidenceUnits(h,g,true)];
 function count(threshold){
  let month,packets=0,skipped=0;const p={...head,evidence:[]};
  function flush(){if(p.evidence.length)packets++;p.evidence=[];}
  for(const u of units){
   const next=u.time?.slice(0,7)??'undated';if(next!==month)flush();month=next;
   const add=()=>p.evidence.push({...u,e:'e'+(p.evidence.length+1)});add();
   if(inputBytes(p)>(packets && p.evidence.length>1?threshold:7800)){
     p.evidence.pop();flush();add();
     if(inputBytes(p)>7800){p.evidence.pop();skipped++;}
   }
  }
  flush();return {packets,skipped};
 }
 out.push({variant,id,units:units.length,emptyEndpoints:count(7800),nonemptyEndpoints:count(5600)});h.close();g.close();
}
console.log(JSON.stringify(out))
