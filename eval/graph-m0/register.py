"""Reconstruct the preregistration from local pinned releases, without running a reader."""
import ast
import hashlib
import json
from pathlib import Path
import subprocess
import sys

import pyarrow.parquet as pq

root, output = map(Path, sys.argv[1:])
sources = json.loads((root/'SOURCES.json').read_text())
used = ['MEME/datasets/MEME', 'MemoryAgentBench/datasets/MemoryAgentBench',
        'MemoryAgentBench/code', 'BEAM/datasets/BEAM', 'VibeMemBench/datasets/VibeMemBench']
versions = {s['path']:s['revision'] for s in sources['git_sources'] if s['path'] in used}
assert set(versions) == set(used)
for name, version in versions.items():
    assert subprocess.check_output(['git','-C',root/name,'rev-parse','HEAD'],text=True).strip() == version

files = {}
def dataset(pattern):
    path, = root.glob(pattern)
    with path.open('rb') as f:
        files[str(path.relative_to(root))] = hashlib.file_digest(f,'sha256').hexdigest()
    return path

# MEME uses positional question IDs within an episode/phase. Endpoints are the
# publisher's position_after_session fields, preserved verbatim (zero-based).
meme = {}
for e in json.loads(dataset('MEME/datasets/MEME/*32k.json').read_text()):
    if e['domain'] == 'software_project':
        meme[e['episode_id']] = {
            p:dict(last_session=e[p+'_questions']['position_after_session'],
                   question_indices=list(range(len(e[p+'_questions']['questions']))))
            for p in ['before','after']}
assert len(meme) == 50
# First stable-ID combination reaching exactly the prespecified 10 / 110 workload.
combinations = {(0,0):[]}
for episode, phases in sorted(meme.items()):
    count = sum(len(p['question_indices']) for p in phases.values())
    for (n,k), ids in list(combinations.items()):
        if n < 10 and k+count <= 110:
            combinations.setdefault((n+1,k+count),ids+[episode])
efficiency = combinations[10,110]

mab = {}
for row in pq.read_table(dataset('MemoryAgentBench/datasets/*/data/Conflict*.parquet')).to_pylist():
    meta = row['metadata']
    mab[meta['source']] = dict(qa_pair_ids=meta['qa_pair_ids'],last_fact=row['context'].splitlines()[-1].split('.')[0])
    assert len(meta['qa_pair_ids']) == len(row['questions']) == 100
    if meta['source'] == 'factconsolidation_mh_6k':
        smoke_id = meta['qa_pair_ids'][0]
        smoke_gold = row['answers'][0]

beam = {}
for tier in ['100K','1M']:
    data = pq.ParquetFile(dataset('BEAM/datasets/BEAM/data/'+tier+'-*.parquet'))
    selected = {}
    for batch in data.iter_batches(batch_size=1,columns=['conversation_id','chat','probing_questions']):
        row, = batch.to_pylist()
        cid = row['conversation_id']
        if cid not in (['1','2','3','4','5'] if tier=='100K' else ['1']):
            continue
        selected[cid] = dict(messages=sum(map(len,row['chat'])))
        if tier=='100K':
            selected[cid]['question_indices'] = {k:list(range(len(v))) for k,v in ast.literal_eval(row['probing_questions']).items()}
        if len(selected)==(5 if tier=='100K' else 1):
            break
    beam[tier] = selected
assert beam['1M']['1']['messages']==1710
assert sum(len(v) for c in beam['100K'].values() for v in c['question_indices'].values())==100

# Only the historical project request from an independent repository enters the
# development slice. The system prompt and subsequent solver trajectory are excluded.
development = dataset('VibeMemBench/datasets/*/history/go/google__yamlfmt/*-105/*.traj.json')
messages = json.loads(development.read_text())['messages']
assert messages[1]['role']=='user'
dev = dict(id='google__yamlfmt-105',path=str(development.relative_to(root)),indices=[1],
           role='user',content_sha256=hashlib.sha256(messages[1]['content'].encode()).hexdigest())
# Add the actual Obelisk revision chain for cross-session decision review in M2.
dev['obelisk_history'] = []
for rev in ['fe8d9da','a42bbcb','e22d9d8']:
    path = 'changes/0008-workspace-path-identity.md'
    commit = subprocess.check_output(['git','rev-parse',rev],text=True).strip()
    blob = subprocess.check_output(['git','show',commit+':'+path])
    dev['obelisk_history'].append(dict(commit=commit,path=path,sha256=hashlib.sha256(blob).hexdigest()))
# Exercise the official answer dispatcher with fixed controls. No model endpoint.
def offline(event,args):
    if event in ('socket.connect','socket.getaddrinfo'):
        raise RuntimeError('network forbidden in scorer dry run')
sys.addaudithook(offline)
sys.path.insert(0,str(root/'MemoryAgentBench/code/utils'))
from eval_other_utils import post_process
smoke = {}
for prediction in ['Belgium','Canada']:
    metrics,_ = post_process({'output':prediction},smoke_gold,{'sub_dataset':'factconsolidation_mh_6k'})
    smoke[prediction] = metrics
assert smoke['Belgium']['exact_match']==1 and smoke['Canada']['exact_match']==0
manifest = dict(versions=versions,sha256=files,selection='deterministic IDs; no RNG',meme=meme,
                meme_efficiency=efficiency,mab=mab,beam=beam,development_only=dev,
                memdev_status='blocked: official task and image manifest unavailable',
                scorer=dict(entry='utils.eval_other_utils.post_process',qa_pair_id=smoke_id,gold=smoke_gold,controls=smoke,model_calls=0))
output.write_text(json.dumps(manifest,indent=2,ensure_ascii=False)+'\n')
