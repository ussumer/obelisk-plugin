"""Counterfactual retrieval on accepted real proposals; no new extraction requests."""
import concurrent.futures, hashlib,json,os,pathlib,shutil,sqlite3,subprocess,time
from prepare import OUT,HERE,RUNNER,save
from trials import retrieve,trial,load
def backup(src,dest):
    with sqlite3.connect('file:'+str(src)+'?mode=ro',uri=True) as a, sqlite3.connect(dest) as b:a.backup(b)
def run(src):
    var=src.parent.name;w=OUT/'cache-study'/var/src.name;w.mkdir(parents=True,exist_ok=True)
    m=json.loads((src/'meta.json').read_text());b=json.loads((src/'build-result.json').read_text())
    h=w/'history.sqlite';g=w/'graph.sqlite'
    for old,new in [(m['history'],h),(m['graph'],g)]:backup(old,new)
    m.update(history=str(h),graph=str(g));save(w/'meta.json',m)
    penv={**os.environ,'OBELISK_EXTRACT_BASE_URL':'https://api.fathompeak.cn/v1','OBELISK_EXTRACT_MODEL':'deepseek-v4.1-flash','OBELISK_EXTRACT_MAX_TOKENS':'16384'}
    result=json.loads(subprocess.check_output(['node',HERE/'project-cache.mjs',h,g],env=penv))
    if not result.get('unchanged'):assert result['cache_hits']==b['counts']['extraction_cache'],(w,result,b)
    save(w/'projection.json',result)
    base=json.loads((src/'A-retrieval.json').read_text())
    partial=retrieve(w,'B');qs=load(var)[src.name]['after_questions']['questions']
    for i,(q,r,a) in enumerate(zip(qs,partial,base)):
        if a['context']==r['context']:
            for ending in ('reader','score'):
                shutil.copyfile(src/f'A-{i:02}.{ending}',w/f'B-{i:02}.{ending}')
        else: trial(w,'B',i,r,q)
    print(var,src.name,result.get('cache_hits'),result.get('claims'),result.get('edges'),sum(a['context']!=r['context'] for a,r in zip(base,partial)),flush=True)
if __name__=='__main__':
    todo={p.parent for p in OUT.glob('*/*/meta.json')}
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        futures=[]
        while todo:
            ready=[w for w in todo if (w/'build-result.json').exists() and len(list(w.glob('A-*.score')))==len(json.loads((w/'meta.json').read_text())['questions'])]
            for w in ready:futures.append(pool.submit(run,w));todo.remove(w)
            if not ready:time.sleep(5)
        for f in concurrent.futures.as_completed(futures):f.result()
