"""Recount paired answers without accessing a model. Cluster bootstrap by episode."""
import collections,hashlib,json,pathlib,random,sqlite3,statistics,sys
root=pathlib.Path(sys.argv[1])
def read(p):return json.loads(p.read_text())
def buckets(rows):
    a=sum(r['A']['correct'] for r in rows);b=sum(r['B']['correct'] for r in rows)
    return dict(n=len(rows),A=a,B=b,A_only=sum(r['A']['correct'] and not r['B']['correct'] for r in rows),B_only=sum(r['B']['correct'] and not r['A']['correct'] for r in rows))
def boot(rows):
    groups=collections.defaultdict(list)
    for r in rows:groups[r['episode']].append(r)
    v=[(sum(int(x['B']['correct'])-int(x['A']['correct']) for x in group),len(group)) for group in groups.values()]
    rng=random.Random(1964613);out=[]
    for i in range(5000):
        sample=rng.choices(v,k=len(v));out.append(100*sum(n for n,k in sample)/sum(k for n,k in sample))
    out.sort();return [round(out[124],2),round(out[4874],2)]
rows=[];builds=[];cost=collections.defaultdict(collections.Counter)
for meta in sorted(root.glob('*/*/meta.json')):
    w=meta.parent; var=w.parent.name;m=read(meta)
    if not (w/'build-result.json').exists():continue
    build=read(w/'build-result.json')
    graph,=w.glob('data/projects/*/graph.sqlite')
    with sqlite3.connect(graph.resolve().as_uri()+'?mode=ro',uri=True) as db:
        receipts=db.execute('SELECT usage,error FROM extraction_attempt').fetchall()
    for usage,error in receipts:
        u=json.loads(usage) if usage else None
        cost[var]['build_attempts']+=1
        if u:cost[var]['build_tokens']+=u['total_tokens']
        else:cost[var]['build_unknown_usage']+=1
    builds.append(dict(variant=var,episode=w.name,messages=m['messages'],errors=[e for u,e in receipts if e],**build))
    if not all((w/f'{a}-retrieval.json').exists() for a in 'AB'):continue
    contexts={a:read(w/f'{a}-retrieval.json') for a in 'AB'}
    for i,q in enumerate(m['questions']):
        if not all((w/f'{a}-{i:02}.score').exists() for a in 'AB'):continue
        row=dict(variant=var,episode=w.name,index=i,question=q['text'],type=q['type'].split(' (')[0])
        for a in 'AB':
            stem=w/f'{a}-{i:02}'
            pred=read(stem.with_suffix('.reader'));score=read(stem.with_suffix('.score'));r=contexts[a][i]
            goldjudge=stem.with_suffix('.judge')
            usage=pred['usage']['total_tokens'];cost[var][a+'_reader_tokens']+=usage
            if goldjudge.exists():cost[var]['judge_tokens']+=read(goldjudge)['usage']['total_tokens']
            row[a]=dict(correct=score['u_pass'],prediction=pred['text'],judge=score,reader_tokens=usage,context_tokens=r['context_tokens'],context_hash=hashlib.sha256(r['context'].encode()).hexdigest(),refs=r['refs'],status=r['status'],matched=r['matched'],edge_visits=r['edges'])
        row['same_context']=row['A']['context_hash']==row['B']['context_hash']
        rows.append(row)
summary={}
for var in ['nofiller','filler32k']:
    rr=[r for r in rows if r['variant']==var]
    if not rr:continue
    ready=[r for r in rr if (r['B']['status'] or {}).get('status')=='ready']
    graph=[r for r in ready if any(via=='graph' for _,via in r['B']['refs'])]
    summary[var]=dict(**buckets(rr),delta_pp_ci95=boot(rr),same_context=sum(r['same_context'] for r in rr),ready=buckets(ready),graph_evidence=buckets(graph),types={t:buckets([r for r in rr if r['type']==t]) for t in sorted({r['type'] for r in rr})},cost=cost[var],published=sum(b['returncodes'][-1]==0 for b in builds if b['variant']==var))
print(json.dumps(summary,ensure_ascii=False,indent=2))
if len(sys.argv)>2:
    assert len(rows)==290 and len(builds)==40,(len(rows),len(builds))
    pathlib.Path(sys.argv[2]).write_text(json.dumps(dict(summary=summary,builds=builds,rows=rows),ensure_ascii=False,indent=1))

if len(sys.argv)>2:
    report=read(pathlib.Path(sys.argv[2]))
    for study in ['cache-study','diagnostic']:
        diag=[]
        for row in rows:
            var,episode,i=row['variant'],row['episode'],row['index']
            w=root/study/var/episode
            if not w.exists():continue
            retrieval=read(w/'B-retrieval.json')[i];prediction=read(w/f'B-{i:02}.reader')
            score=read(w/f'B-{i:02}.score')
            same=hashlib.sha256(retrieval['context'].encode()).hexdigest()==row['A']['context_hash']
            b=dict(correct=score['u_pass'],prediction=prediction['text'],judge=score,status=retrieval['status'],refs=retrieval['refs'],matched=retrieval['matched'],edge_visits=retrieval['edges'])
            diag.append(dict(variant=var,episode=episode,index=i,type=row['type'],question=row['question'],A=row['A'],B=b,same_context=same,added_refs=len({ref for ref,_ in b['refs']}-{ref for ref,_ in row['A']['refs']})))
        assert len(diag)==(290 if study=='cache-study' else 16),(study,len(diag))
        report[study]=dict(rows=diag,summary={})
        for v in ['nofiller','filler32k']:
            subset=[r for r in diag if r['variant']==v]
            change=[r for r in subset if not r['same_context']]
            s=dict(**buckets(subset),changed=buckets(change),graph_refs=sum(any(via=='graph' for _,via in r['B']['refs']) for r in subset),gained_refs=sum(r['added_refs']>0 for r in subset))
            if study=='cache-study':
                s['paired_ci95_pp']=boot(subset)
                proj=[read(p) for p in (root/study/v).glob('*/projection.json')]
                s['claims']=sum(x.get('claims',0) for x in proj);s['edges']=sum(x.get('edges',0) for x in proj)
            report[study]['summary'][v]=s
    pathlib.Path(sys.argv[2]).write_text(json.dumps(report,ensure_ascii=False,indent=1))
