"""Materialize the registered public dialogue prefix, omitting every annotation."""
import datetime as dt
import json, os, pathlib, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

D=pathlib.Path('/mnt/c/dev/penguin/benchmarks/memory/MEME/datasets/MEME')
OUT=pathlib.Path(sys.argv[1]).resolve()
RUNNER=pathlib.Path(os.environ['MEME_RUNNER'])
HERE=pathlib.Path(__file__).resolve().parent
def load(name):
    return {x['episode_id']:x for x in json.loads((D/('meme_'+name+'.json')).read_text())}
def save(path,obj):
    path.write_text(json.dumps(obj,ensure_ascii=False))
def env(w):
    return {**os.environ,'OBELISK_DATA_HOME':str(w/'data'),**{'OBELISK_'+s+'_ROOT':str(w/s) for s in ['PENGUIN','CODEX','CLAUDE','DSH']}}
def materialize(item):
    variant,episode=item
    w=OUT/variant/episode['episode_id']; w.mkdir(parents=True,exist_ok=True)
    for s in ['PENGUIN','CODEX','CLAUDE','DSH']:(w/s).mkdir(exist_ok=True)
    qs=episode['after_questions'];sessions=episode['sessions'][:qs['position_after_session']+1]
    for i,session in enumerate(sessions):
        name=f's{i:04d}'
        rows=[{'type':'session_meta','payload':{'session_id':name,'workspace':str(w)}}]
        stamp=dt.datetime.strptime(session['timestamp'],'%Y/%m/%d (%a) %H:%M').replace(tzinfo=dt.timezone.utc)
        for j,turn in enumerate(session['conversation']):
            rows.append({'timestamp':(stamp+dt.timedelta(microseconds=j)).isoformat(),'type':'model_msg','payload':{'type':'message','role':turn['role'],'text':turn['content']}})
        (w/'PENGUIN'/(name+'.jsonl')).write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in rows))
    check=w/'check.mjs';check.write_text("export default ({sql})=>sql(\"select count(*) n from records where kind='message'\")")
    n=json.loads(subprocess.check_output(['node',RUNNER,check],env=env(w),cwd=w))[0]['n']
    assert n==sum(len(s['conversation']) for s in sessions)
    h,=(w/'data/projects').glob('*/history.sqlite'); g=h.with_name('graph.sqlite')
    subprocess.run(['node',RUNNER.parent/'cli.js','graph','build','--history',h,'--graph',g],check=True,stdout=subprocess.DEVNULL)
    save(w/'meta.json',{'history':str(h),'graph':str(g),'messages':n,'questions':[{'type':q['task_type'],'text':q['question']} for q in qs['questions']]})
    return (variant,episode['episode_id'],n)
if __name__=='__main__':
    variants={s:load(s) for s in ['nofiller','filler32k']}; ids=sorted(i for i in load('filler128k') if i.startswith('sw_'))
    assert len(ids)==20
    jobs=[(s,variants[s][i]) for i in ids for s in variants]
    for result in ThreadPoolExecutor(4).map(materialize,jobs):print(*result,flush=True)
