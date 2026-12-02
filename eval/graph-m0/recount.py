"""Independently verify saved A-group evidence and count the published serialization."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
from collections import Counter
from contextlib import closing

import tiktoken

base = Path(sys.argv[1]).resolve()
summary = json.loads((base/'summary.json').read_text())
questions = {q['id']:q for q in json.loads((Path(__file__).with_name('questions.json')).read_text())}
enc = tiktoken.get_encoding('o200k_base')


def wire(x):
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'))


def counts(s):
    return len(s.encode()), len(enc.encode_ordinary(s))


totals = Counter()
cases = set()
resolved = 0
for snap in summary['snapshots']:
    phase, space = snap['phase'], snap['workspace']
    db = base/'frozen'/phase/space/'history.sqlite'
    assert hashlib.sha256(db.read_bytes()).hexdigest() == snap['sha256']
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro&immutable=1',uri=True)) as conn:
        assert conn.execute('select max(seq) from ingest_changes').fetchone()[0] == snap['H']
        records = {}
        indices = Counter()
        for ref, session, raw, speaker in conn.execute('select stable_ref,session,raw,speaker from records order by session,start'):
            key = f'{session}:{indices[session]}'
            indices[session] += 1
            records[ref] = (key, raw, speaker)
        assert len(records) == snap['count']
    if space != 'A':
        continue
    for path in sorted((base/'runs'/phase).glob('*/*.json')):
        data = json.loads(path.read_text())
        q = questions[data['id']]
        key = (phase,int(path.parent.name),path.stem)
        assert key == (data['phase'],data['run'],data['id']) and key not in cases
        cases.add(key)
        first,*calls = data['calls']
        hits = first['output']
        assert first['tool']=='fts' and first['args']==[q['fts'],{'limit':20}]
        assert len(calls)==len(hits)==len(data['context'])
        locations = []
        for hit,call,item in zip(hits,calls,data['context']):
            ref = hit['stable_ref']
            native,raw,speaker = records[ref]
            assert call==dict(tool='resolve',args=[ref],output=raw.decode())
            assert item==dict(ref=ref,speaker=speaker,timestamp=hit['timestamp'],raw=raw.decode())
            if native=='storage:2':
                assert speaker=='tool' and raw.endswith(b'\r\n') and b'checksum mismatch at page 17' in raw
            if native in ('storage:3','storage:4'):
                assert speaker == ('assistant' if native=='storage:3' else 'user')
            locations.append(native)
            resolved += 1
        assert locations==data['native_locations']
        groups = [bool(set(group)&set(locations)) for group in q['required']]
        assert groups==data['required_groups_hit']
        assert sorted(set(q['allowed']) & set(locations))==data['allowed_hits']
        assert data['answerable']==bool(q['first'] and phase>=q['first'])
        if q['first']:
            assert all(groups)==data['answerable']
        rb,rt = map(sum,zip(*(counts(wire(c['output'])) for c in data['calls'])))
        cb,ct = counts('\n'.join(map(wire,data['context'])))
        assert ct<=5000 and data['control_entries']==len(hits) and not data['truncated']
        metrics = dict(read_bytes=rb,read_tokens=rt,context_bytes=cb,context_tokens=ct)
        assert metrics==data['metrics']
        totals.update(metrics)
assert cases=={(p,i,q) for p in ('10','11','12') for i in (1,2,3) for q in questions}
assert dict(totals)==summary['totals']
print(json.dumps(dict(cases=len(cases),resolved=resolved,**totals)))
