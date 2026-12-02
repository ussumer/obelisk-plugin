// Host-only recorder. No request headers (and therefore no credentials) are persisted.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const directory=process.env.PILOT_AUDIT_DIR, kind=process.env.PILOT_KIND;
const expected=JSON.parse(readFileSync(process.env.PILOT_ALLOWED));
const transport=globalThis.fetch;
let sequence=0;
globalThis.fetch=async(url,options)=>{
  assert.equal(url,'https://api.fathompeak.cn/v1/chat/completions');
  assert.equal(options.redirect,'error');
  const body=JSON.parse(options.body);
  assert.equal(body.model,'deepseek-v4.1-flash');
  if(kind==='build'){
    const packet=JSON.parse(body.messages[1].content);
    for(const u of packet.evidence){
      assert.ok(Object.hasOwn(expected,u.ref));assert.equal(u.source,'penguin');
      assert.equal(u.session,'factconsolidation_mh_6k');
      assert.deepEqual(u.path,['payload','text']);
      assert.equal(expected[u.ref].slice(u.start,u.start+u.text.length),u.text);
      if(u.document?.text)assert.equal(u.document.text,expected[u.ref]);
    }
    for(const k of packet.known)assert.ok(Object.hasOwn(expected,k.ref));
  } else assert.deepEqual(body,expected);
  const base=join(directory,kind+'-'+String(++sequence).padStart(3,'0'));
  const start=Date.now();
  writeFileSync(base+'.request.json',JSON.stringify({utc:new Date(start).toISOString(),url,body}),{flag:'wx'});
  try{
    const res=await transport(url,options),raw=await res.clone().text();
    writeFileSync(base+'.response.json',JSON.stringify({elapsed_ms:Date.now()-start,http:res.status,body:raw}),{flag:'wx'});
    return res;
  }catch(error){
    writeFileSync(base+'.error.json',JSON.stringify({elapsed_ms:Date.now()-start,error:String(error)}),{flag:'wx'});throw error;
  }
};
