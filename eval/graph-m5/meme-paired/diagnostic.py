import concurrent.futures,json,os,pathlib,sqlite3,subprocess,time
from prepare import OUT,HERE,RUNNER,save
from trials import retrieve,trial,load
def run(var):
    src=OUT/var/'sw_001'; w=OUT/'diagnostic'/var/'sw_001';w.mkdir(parents=True,exist_ok=True)
    m=json.loads((src/'meta.json').read_text())
    h=w/'history.sqlite';g=w/'graph.sqlite'
    if not h.exists():
        with sqlite3.connect('file:'+m['history']+'?mode=ro',uri=True) as orig,sqlite3.connect(h) as dest:orig.backup(dest)
    m.update(history=str(h),graph=str(g));save(w/'meta.json',m)
    cli=RUNNER.parent/'cli.js';flags=['--history',h,'--graph',g]
    ae={**os.environ,'OBELISK_EXTRACT_BASE_URL':'https://api.fathompeak.cn/v1','OBELISK_EXTRACT_MODEL':'deepseek-v4.1-flash','OBELISK_EXTRACT_MAX_TOKENS':'16384'}
    if not g.exists(): subprocess.run(['node',cli,'graph','build',*flags],check=True,stdout=subprocess.DEVNULL)
    t=time.monotonic()
    for attempt in range(3):
        with (w/f'extract-{attempt}.log').open('w') as f:
            r=subprocess.run(['node','--import',HERE/'no-thinking.mjs',cli,'graph','extract',*flags,'--max-calls','100000'],env=ae,stdout=f,stderr=f)
        if not r.returncode:break
        if not any(s in (w/f'extract-{attempt}.log').read_text().lower() for s in ['fetch failed','timeout','429','502','503','504']):break
    save(w/'build-result.json',dict(returncode=r.returncode,seconds=time.monotonic()-t))
    qs=load(var)['sw_001']['after_questions']['questions']
    rs=retrieve(w,'B')
    for i,(q,r) in enumerate(zip(qs,rs)):trial(w,'B',i,r,q)
if __name__=='__main__':
    list(concurrent.futures.ThreadPoolExecutor(2).map(run,['nofiller','filler32k']))
