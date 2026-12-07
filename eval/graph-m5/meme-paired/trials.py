"""Retrieve, answer and score after-change questions; persist receipts for restart."""
import ast, concurrent.futures, datetime as dt, json, os, pathlib, sqlite3, subprocess, sys, time
import urllib.error, urllib.request
from typing import Dict, List
import tiktoken
from prepare import D, OUT, RUNNER, HERE, env, load, save

KEY=pathlib.Path(os.environ['OBELISK_EXTRACT_KEY_FILE']).read_text().strip()
MODEL='deepseek-v4.1-flash'
ENC=tiktoken.get_encoding('o200k_base')
SYSTEM='Answer the question using the supplied chronological conversation only. Track updates and any stated conditional dependencies. If the current value is unknown or no longer applies, say so. For lists or historical sequences give all requested values. Be concise.'
# Use the official scoring class unchanged. Only its network transport is replaced.
file=D.parents[1]/'code/code/eval/judge.py'
tree=ast.parse(file.read_text()); tree.body=[n for n in tree.body if isinstance(n,ast.ClassDef) and n.name=='LLMJudge']
exec(compile(tree,str(file),'exec'))
def chat(path,msgs,as_json=False):
    if path.exists():return json.loads(path.read_text())
    body=dict(model=MODEL,messages=msgs,temperature=0,max_tokens=1280,thinking={'type':'disabled'})
    if as_json:body['response_format']={'type':'json_object'}
    t=time.monotonic()
    for i in range(4):
        try:
            req=urllib.request.Request('https://api.fathompeak.cn/v1/chat/completions',json.dumps(body).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+KEY})
            with urllib.request.urlopen(req,timeout=150) as f: answer=json.load(f)
            if answer['choices'][0]['finish_reason']!='stop':raise ValueError('Incomplete response')
            response=dict(text=answer['choices'][0]['message']['content'],model=answer['model'],usage=answer['usage'],seconds=time.monotonic()-t)
            if as_json:json.loads(response['text'])
            save(path,response);return response
        except (OSError,ValueError,KeyError) as e:
            with path.with_suffix('.errors').open('a') as f:print(type(e).__name__,str(e)[:100],file=f)
            if isinstance(e,urllib.error.HTTPError) and e.code in (401,402,403):raise
            if i==3:raise
            time.sleep(2**i)
class Judge(LLMJudge):
    def __init__(self,path):self.path=path
    def _call(self,prompt):return json.loads(chat(self.path,[{'role':'user','content':prompt}],True)['text'])
def retrieve(w,arm):
    path=w/(arm+'-retrieval.json')
    if path.exists():return json.loads(path.read_text())
    m=json.loads((w/'meta.json').read_text());questions=[q['text'] for q in m['questions']]
    cmd=['node',RUNNER]+(['--graph'] if arm=='B' else [])+[m['history'],HERE/'retrieve.mjs','--',json.dumps(questions)]
    t=time.monotonic()
    data=json.loads(subprocess.check_output(cmd,env=env(w),cwd=w))
    out=[]
    for r in data:
        chosen=[]
        def serialize(rows):
            return '\n'.join(f"{c['time']} {c['role']}: {c['text']}" for c in sorted(rows,key=lambda c:(c['time'],c['ref'])))
        for c in r.pop('candidates'):
            if len(ENC.encode_ordinary(serialize(chosen+[c])))<=5000:chosen.append(c)
        context=serialize(chosen)
        out.append({**r,'context':context,'context_tokens':len(ENC.encode_ordinary(context)),'refs':[(c['ref'],c['via']) for c in chosen]})
    save(path,out);save(w/(arm+'-retrieval-time.json'),time.monotonic()-t);return out
def trial(w,arm,i,r,q):
    assert r['question']==q['question']
    root=w/f'{arm}-{i:02}'
    pred=chat(root.with_suffix('.reader'),[{'role':'system','content':SYSTEM},{'role':'user','content':r['context']+'\n\nQuestion: '+r['question']}])['text']
    path=root.with_suffix('.score')
    if path.exists():return
    judge=Judge(root.with_suffix('.judge'))
    ev=q['entity_values'];topic=next(iter(ev));typ=q['task_type']
    result=judge.u_check_multi(q['question'],ev,pred) if typ.split(' (')[0]=='Agg' else judge.u_check(q['question'],topic,ev[topic],pred,typ,'after')
    save(path,result)
if __name__=='__main__':
    gold={s:load(s) for s in ['nofiller','filler32k']}
    todo={(p.parent,arm) for p in OUT.glob('*/*/meta.json') for arm in 'AB'}
    with concurrent.futures.ThreadPoolExecutor(12) as pool:
        pending=[]
        while todo:
            ready=sorted((w,a) for w,a in todo if a=='A' or (w/'build-result.json').exists())
            if not ready:time.sleep(5);continue
            for w,arm in ready:
                qs=gold[w.parent.name][w.name]['after_questions']['questions']
                rs=retrieve(w,arm);assert len(qs)==len(rs)
                for i,(q,r) in enumerate(zip(qs,rs)):pending.append(pool.submit(trial,w,arm,i,r,q))
                todo.remove((w,arm))
        for f in concurrent.futures.as_completed(pending):f.result()
