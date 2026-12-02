"""Run the installed Stage 1 Skill against three frozen prefixes (Linux)."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from collections import defaultdict
from contextlib import closing
from time import monotonic_ns

import tiktoken

HERE = Path(__file__).resolve().parent
PHASES = ('10', '11', '12')
ENC = tiktoken.get_encoding('o200k_base')


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def publish(row, roots, projects, expected):
    phase, space, source, session, date, role, kind, call, text = row
    project = str(projects / space)
    file = roots / source / space / (session + '.jsonl')
    file.parent.mkdir(exist_ok=True, parents=True)
    header = {'session_id': session, 'workspace': project} if source == 'penguin' else {'id': session, 'cwd': project}
    rows = [] if file.exists() else [{'type': 'session_meta', 'payload': header}]
    if source == 'codex':
        payload = {'type': 'user_message' if role == 'user' else 'agent_message', 'message': text}
        envelope = 'event_msg'
    else:
        envelope = 'model_msg'
        if kind == 'call':
            payload = {'type': 'tool_call', 'name': 'migrate', 'tool_call_id': call, 'arguments': text}
        elif kind == 'result':
            payload = {'type': 'tool_call_output', 'tool_call_id': call, 'status': 'failed', 'output': text}
        else:
            payload = {'type': 'message', 'role': role, 'text': text}
    rows.append({'timestamp': date + 'T12:00:00Z', 'type': envelope, 'payload': payload})
    with file.open('ab') as stream:
        for record in rows:
            raw = compact(record) + '\r\n'
            expected[space][session].append(raw)
            stream.write(raw.encode())


def skill(runner, work, env, script, body, database=None):
    script.write_text('export default ' + body)
    args = ['node', runner] + ([database] if database else []) + [script]
    return json.loads(subprocess.check_output(args, cwd=work, env=env))


def freeze(db, dest):
    with closing(sqlite3.connect(db)) as conn:
        assert conn.execute('pragma wal_checkpoint(truncate)').fetchone()[0] == 0
    dest.parent.mkdir(parents=True)
    shutil.copyfile(db, dest)
    with closing(sqlite3.connect(dest)) as conn:
        conn.execute('pragma journal_mode=delete')
        if conn.execute("select 1 from sqlite_master where name='tracked_roots'").fetchone():
            assert conn.execute("select count(*) from tracked_roots").fetchone() == (0,)
    dest.chmod(0o444)
    dest.parent.chmod(0o555)


INSPECT = """({sql,resolve})=>({
  workspace:sql('SELECT workspace FROM archive_space')[0].workspace,
  H:sql('SELECT max(seq) AS h FROM ingest_changes')[0].h,
  rows:sql('SELECT session,stable_ref,speaker FROM records ORDER BY session,start').map(row=>
    ({...row,raw:resolve(row.stable_ref).toString('utf8')}))
})"""


def capture(out, runner):
    history = json.loads((HERE / 'history.json').read_text())
    roots, projects = out / 'logs', out / 'projects'
    for space in 'AB':
        (projects / space).mkdir(parents=True)
    for source in ['penguin', 'codex', 'dsh']:
        (roots / source).mkdir(parents=True)
    env = dict(os.environ, HOME=str(out/'home'), OBELISK_DATA_HOME=str(out/'archives'), PENGUIN_SESSION_ID='')
    Path(env['HOME']).mkdir()
    for source in ['penguin', 'codex', 'dsh', 'claude']:
        env['OBELISK_' + source.upper() + '_ROOT'] = str(roots / source)
    expected = {k: defaultdict(list) for k in 'AB'}
    snapshots = {}
    for phase in PHASES:
        for row in history:
            if row[0] == phase:
                publish(row, roots, projects, expected)
        for space in 'AB':
            project = projects / space
            result = skill(runner, project, env, out/'sync.mjs', INSPECT)
            assert result['workspace'] == str(project)
            refs, by_session = {}, defaultdict(list)
            for row in result['rows']:
                seq = len(by_session[row['session']])
                refs[row['stable_ref']] = f"{row['session']}:{seq}"
                by_session[row['session']].append(row['raw'])
            assert dict(by_session) == dict(expected[space]), (space, phase)
            dbs = list((out/'archives/projects').glob('*/history.sqlite'))
            for db in dbs:
                with closing(sqlite3.connect(db)) as conn:
                    if conn.execute('select workspace from archive_space').fetchone()[0] == str(project):
                        break
            else:
                raise RuntimeError('workspace archive missing')
            dest = out/'frozen'/phase/space/'history.sqlite'
            freeze(db, dest)
            snapshots[phase,space] = dest, sha(dest), result, refs
    roots.rename(out / 'removed-source-logs')
    return snapshots, env


def measure(items):
    text = '\n'.join(map(compact, items))
    return dict(bytes=len(text.encode()), tokens=len(ENC.encode_ordinary(text)))


def run(out, runner):
    snapshots, env = capture(out, runner)
    questions = json.loads((HERE/'questions.json').read_text())
    manifest, totals = [], []
    for (phase, space), (db, digest, expected, refs) in snapshots.items():
        check = skill(runner, out, env, out/'verify.mjs', INSPECT, db)
        assert check == expected
        other = 'B' if space == 'A' else 'A'
        outside = (set(snapshots['12',other][3]) | set(snapshots['12',space][3])) - set(refs)
        probe = '''({resolve})=>REFS.map(ref=>{
            try {resolve(ref);return false;} catch(e){return /Unknown evidence reference/.test(e.message);}
        })'''.replace('REFS',compact(sorted(outside)))
        rejected = skill(runner, out, env, out/'boundary.mjs', probe, db)
        assert len(rejected)==len(outside) and all(rejected)
        manifest.append(dict(phase=phase, workspace=space, sha256=digest, H=check['H'],
                             count=len(refs),rejected_refs=len(rejected),sources={'penguin':'scanned','codex':'scanned',
                             'dsh':'scanned-empty','claude':'unscanned-missing-root'}))
        if space == 'B':
            continue
        by_ref = {r['stable_ref']:r for r in check['rows']}
        for repeat in range(1, 4):
            directory = out/'runs'/phase/str(repeat)
            directory.mkdir(parents=True)
            local = dict(env, HOME=str(directory), OBELISK_DATA_HOME=str(directory/'data'))
            for q in questions:
                # Only the search expression crosses into the permission-limited query worker.
                expr = compact(q['fts'])
                body = """({fts,resolve})=>{
                    const hits=fts(EXPR,{limit:20});
                    return [{tool:'fts',args:[EXPR,{limit:20}],output:hits},
                      ...hits.map(h=>({tool:'resolve',args:[h.stable_ref],
                        output:resolve(h.stable_ref).toString('utf8')}))];
                }""".replace('EXPR', expr)
                start = monotonic_ns()
                calls = skill(runner, directory, local, directory/'search.mjs', body, db)
                elapsed = monotonic_ns() - start
                hits = calls[0]['output']
                assert len(hits) == len(calls)-1
                for hit, call in zip(hits, calls[1:]):
                    ref = hit['stable_ref']
                    assert call['args'] == [ref] and call['output'] == by_ref[ref]['raw']
                    assert hit['speaker'] == by_ref[ref]['speaker']
                retrieved = [refs[h['stable_ref']] for h in hits]
                groups = [bool(set(g) & set(retrieved)) for g in q['required']]
                answerable = bool(q['first'] and phase >= q['first'])
                if answerable:
                    assert all(groups), (q['id'],phase,retrieved)
                elif q['first']:
                    assert not all(groups)
                context = [dict(ref=h['stable_ref'], speaker=h['speaker'], timestamp=h['timestamp'],
                                raw=c['output']) for h,c in zip(hits,calls[1:])]
                budget = measure(context)
                assert budget['tokens'] <= 5000  # Entire native context fits control on this fixture.
                reads = [measure([c['output']]) for c in calls]
                metrics = dict(read_bytes=sum(r['bytes'] for r in reads), read_tokens=sum(r['tokens'] for r in reads),
                               context_bytes=budget['bytes'],context_tokens=budget['tokens'])
                record = dict(group='A',phase=phase,run=repeat,id=q['id'],question=q['question'],calls=calls,
                              context=context,control_entries=len(context),truncated=False,metrics=metrics,
                              native_locations=retrieved,allowed_hits=sorted(set(q['allowed']) & set(retrieved)),
                              required_groups_hit=groups,answerable=answerable,expected_gap=q['gap'],
                              elapsed_ns=elapsed,answer=None,judge=None,score=None,api_calls=0)
                dump(directory/(q['id']+'.json'),record)
                totals.append(metrics)
    for db,digest,_,_ in snapshots.values():
        assert sha(db) == digest and list(db.parent.iterdir()) == [db]
    summary = dict(node=subprocess.check_output(['node','-v'],text=True).strip(),encoding=ENC.name,
                   tiktoken=tiktoken.__version__,questions=len(questions),runs=len(totals),snapshots=manifest,
                   totals={key:sum(t[key] for t in totals) for key in totals[0]})
    dump(out/'summary.json',summary)
    print(compact(summary['totals']))


if __name__ == '__main__':
    output, installed = map(lambda p: Path(p).resolve(), sys.argv[1:])
    output.mkdir(parents=True, exist_ok=False)
    run(output, installed)
