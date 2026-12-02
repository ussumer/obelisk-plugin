"""Prepare two development-only workspaces. This command never calls a model."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
registry = json.loads((ROOT/'eval/graph-m0/registration.json').read_text())
registration = registry['development_only']
out, data = (Path(arg).resolve() for arg in sys.argv[1:])
out.mkdir(parents=True, exist_ok=False)
selected = {}
def sha(b):
    return hashlib.sha256(b).hexdigest()

def prepare(name, rows):
    work = out/name
    logs = work/'logs'
    logs.mkdir(parents=True)
    manifest = []
    for session, role, time, snippet, origin, start in rows:
        events = [dict(type='session_meta',payload=dict(session_id=session,workspace=str(work))),
                  dict(type='model_msg',payload=dict(type='message',role=role,text=snippet))]
        if time: events[1]['timestamp'] = time
        (logs/(session+'.jsonl')).write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in events))
        manifest.append(dict(session=session,role=role,time=time,origin=origin,field_start_utf8=start,
                             bytes=len(snippet.encode()),sha256=sha(snippet.encode()),text=snippet))
    selected[name] = manifest
    env = dict(os.environ,OBELISK_DATA_HOME=str(work/'data'),OBELISK_PENGUIN_ROOT=str(logs))
    env.update({'OBELISK_'+s+'_ROOT':str(work/('absent-'+s)) for s in ('CODEX','DSH','CLAUDE')})
    script = work/'check.mjs'
    script.write_text("export default ({sql})=>sql('SELECT max(seq) AS H FROM ingest_changes')")
    subprocess.run(['node',ROOT/'skills/history-research/scripts/query.mjs',script],cwd=work,env=env,check=True)
    history, = (work/'data/projects').glob('*/history.sqlite')
    subprocess.run(['node',ROOT/'trace.mjs','graph','build','--history',history,'--graph',work/'graph.sqlite'],
                   cwd=work,env=env,check=True)
    (work/'history-path').write_text(str(history))

markers = [
    ('两者均未命中时只读检查','有匹配时沿用它原先的路径和数据库。'),
    ('未知哈希只有在','直接按该库原绑定拼写访问时，错误仍由实际打开流程报告。'),
    ('0008 仅修复当前工作区的日志归属。','下文的跨拼写找库、过渡库及短锁恢复是已撤回方案的历史记录。')]
rows = []
for doc,(left,right) in zip(registration['obelisk_history'],markers,strict=True):
    rev=doc['commit']
    b=subprocess.check_output(['git','show',rev+':'+doc['path']],cwd=ROOT)
    assert sha(b)==doc['sha256']
    a=b.index(left.encode());z=b.index(right.encode(),a)+len(right.encode())
    time=subprocess.check_output(['git','show','-s','--format=%cI',rev],cwd=ROOT,text=True).strip()
    rows.append((rev[:7],'maintainer',time,b[a:z].decode(),rev+':'+doc['path'],a))
prepare('obelisk',rows)
dataset='VibeMemBench/datasets/VibeMemBench'
assert subprocess.check_output(['git','-C',data/dataset,'rev-parse','HEAD'],text=True).strip()==registry['versions'][dataset]
trajectory=(data/registration['path']).read_bytes()
assert sha(trajectory)==registry['sha256'][registration['path']]
source=json.loads(trajectory)['messages'][1]
text=source['content']
assert source['role']=='user' and sha(text.encode())==registration['content_sha256']
# Take only the project request; preserve the author's report about the error as user speech.
start=text.index('Doublestar excludes');end=text.index('</pr_description>')
prepare('yamlfmt',[(registration['id'],'user',None,text[start:end].strip(),registration['path']+'#messages[1].content',len(text[:start].encode()))])
(out/'selected.json').write_text(json.dumps(selected,ensure_ascii=False,indent=2)+'\n')
