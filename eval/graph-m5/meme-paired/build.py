import concurrent.futures, json, os, pathlib, sqlite3, subprocess, sys, time
base=pathlib.Path(sys.argv[1]); cli=pathlib.Path(os.environ['MEME_RUNNER']).parent/'cli.js'
env={**os.environ,'OBELISK_EXTRACT_BASE_URL':'https://api.fathompeak.cn/v1','OBELISK_EXTRACT_MODEL':'deepseek-v4.1-flash','OBELISK_EXTRACT_MAX_TOKENS':'16384'}
def build(meta):
    w=meta.parent; m=json.loads(meta.read_text()); h,g=m['history'],m['graph']
    args=['node',cli,'graph','extract','--history',h,'--graph',g,'--max-calls','100000']
    t=time.monotonic()
    logs=[]
    for i in range(3):
        with (w/f'extract-{i}.log').open('w') as log:
            r=subprocess.run(args,env=env,stdout=log,stderr=log)
        raw=(w/f'extract-{i}.log').read_text()
        logs.append(r.returncode)
        if not r.returncode or not any(x in raw.lower() for x in ('timeout','fetch failed','429','502','503','504','socket','terminated','network')):break
        time.sleep(5*(i+1))
    with sqlite3.connect(g) as db:
        counts={k:db.execute('select count(*) from '+k).fetchone()[0] for k in ['extraction_attempt','extraction_cache','claim_version','graph_relation'] if db.execute('select 1 from sqlite_master where name=?',(k,)).fetchone()}
    (w/'build-result.json').write_text(json.dumps(dict(returncodes=logs,seconds=time.monotonic()-t,counts=counts)))
    print(w.parent.name,w.name,logs,counts,flush=True)
if __name__=='__main__':
    jobs=sorted(base.glob('*/*/meta.json'),key=lambda p:(p.parent.name,p.parent.parent.name))
    assert len(jobs)==40,len(jobs)
    list(concurrent.futures.ThreadPoolExecutor(12).map(build,jobs))
