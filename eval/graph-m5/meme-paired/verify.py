"""Offline cross-check of published sample identity, answer inputs and pair counts."""
import collections,hashlib,json,pathlib,sqlite3,sys
import tiktoken
root=pathlib.Path(sys.argv[1])
report=json.loads(pathlib.Path(sys.argv[2]).read_text())
data=pathlib.Path('/mnt/c/dev/penguin/benchmarks/memory/MEME/datasets/MEME')
enc=tiktoken.get_encoding('o200k_base')
def read(path):return json.loads(path.read_text())
def members(path):return {r['episode_id']:r for r in read(path)}
ids={i for i in members(data/'meme_filler128k.json') if i.startswith('sw_')}
assert len(ids)==20
import importlib.util
judge_file=data.parents[1]/'code/code/eval/judge.py'
spec=importlib.util.spec_from_file_location('meme_official_judge',judge_file)
official=importlib.util.module_from_spec(spec)
spec.loader.exec_module(official)
class ReplayJudge(official.LLMJudge):
    def __init__(self,receipt):self.receipt=receipt
    def _call(self,prompt):return json.loads(read(self.receipt)['text'])
def check_score(stem,q,receipt):
    pred=read(stem.with_suffix('.reader'))['text']
    judge=ReplayJudge(receipt);values=q['entity_values'];kind=q['task_type']
    if kind.split(' (')[0]=='Agg':score=judge.u_check_multi(q['question'],values,pred)
    else:
        name=next(iter(values));score=judge.u_check(q['question'],name,values[name],pred,kind,'after')
    assert score==read(stem.with_suffix('.score')),(stem,kind)
lookup={(r['variant'],r['episode'],r['index']):r for r in report['rows']}
assert len(lookup)==290
for variant in ['nofiller','filler32k']:
    source=members(data/('meme_'+variant+'.json'))
    tally=collections.Counter()
    for eid in sorted(ids):
        w=root/variant/eid
        ep=source[eid];qs=ep['after_questions'];terms=qs['questions']
        with sqlite3.connect(next(w.glob('data/projects/*/history.sqlite')).resolve().as_uri()+'?mode=ro',uri=True) as db:
            refs={}
            for ref,session,raw in db.execute("select stable_ref,session,raw from records where kind='message' order by session,start"):
                msg=json.loads(bytes(raw))
                refs[ref]=(session, msg['timestamp'],msg['payload']['role'],msg['payload']['text'])
        expected=[(f's{i:04d}',turn['role'],turn['content']) for i,s in enumerate(ep['sessions'][:qs['position_after_session']+1]) for turn in s['conversation']]
        assert [(session,role,text) for session,time,role,text in refs.values()]==expected
        for arm in ['A','B']:
            inputs=read(w/(arm+'-retrieval.json'))
            assert len(inputs)==len(terms)
            for i,(r,q) in enumerate(zip(inputs,terms)):
                used=[(ref,refs[ref]) for ref,_ in r['refs']]
                assert len(used)==len(set(ref for ref,_ in used))
                context='\n'.join(f'{time} {role}: {text}' for ref,(s,time,role,text) in sorted(used,key=lambda e:(e[1][1],e[0])))
                assert context==r['context'] and len(enc.encode_ordinary(context))==r['context_tokens']<=5000
                assert r['question']==q['question']
                result=lookup[variant,eid,i][arm]
                assert result['context_hash']==hashlib.sha256(context.encode()).hexdigest()
                assert result['prediction']==read(w/f'{arm}-{i:02}.reader')['text']
                assert result['correct']==read(w/f'{arm}-{i:02}.score')['u_pass']
                tally[arm]+=int(result['correct'])
                stem=w/f'{arm}-{i:02}';check_score(stem,q,stem.with_suffix('.judge'))
        cache=root/'cache-study'/variant/eid
        projection=read(cache/'projection.json')
        if not projection.get('unchanged'):assert projection['cache_hits']==read(w/'build-result.json')['counts']['extraction_cache']
        a_context=read(w/'A-retrieval.json')
        for i,(r,q) in enumerate(zip(read(cache/'B-retrieval.json'),terms)):
            used=[(ref,refs[ref]) for ref,_ in r['refs']]
            context='\n'.join(f'{time} {role}: {text}' for ref,(s,time,role,text) in sorted(used,key=lambda e:(e[1][1],e[0])))
            assert context==r['context'] and len(enc.encode_ordinary(context))<=5000
            same=context==a_context[i]['context'];stem=cache/f'B-{i:02}'
            check_score(stem,q,(w/f'A-{i:02}.judge') if same else stem.with_suffix('.judge'))
    assert all(tally[a]==report['summary'][variant][a] for a in ['A','B'])
    print(variant,'20 episodes, 145 pairs, evidence and score verified',dict(tally))
