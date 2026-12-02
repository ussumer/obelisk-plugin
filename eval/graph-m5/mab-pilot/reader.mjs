import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const [work,label]=process.argv.slice(2);
const body=JSON.parse(readFileSync(join(work,'trials',label+'.body.json')));
const started=Date.now();
let prediction='',failure=null;
try{
  const key=readFileSync(process.env.OBELISK_EXTRACT_KEY_FILE,'utf8').trim();
  const response=await fetch('https://api.fathompeak.cn/v1/chat/completions',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(120000),
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!response.ok)throw Error('HTTP '+response.status);
  const result=await response.json(),choice=result.choices?.[0];
  if(choice?.finish_reason!=='stop'||typeof choice.message?.content!=='string'||!/^deepseek-v4[.-]1-flash(?:-\d+)?$/.test(result.model))
    throw Error('Incomplete or unexpected reader response');
  prediction=choice.message.content.trim();
}catch(e){failure=String(e);}
writeFileSync(join(work,'trials',label+'.prediction.json'),JSON.stringify({prediction,failure,elapsed_ms:Date.now()-started}),{flag:'wx'});
