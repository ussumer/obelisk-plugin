from common import *
from datetime import datetime, timezone, timedelta
import re
import sqlite3

work,runner=map(lambda x:Path(x).resolve(),sys.argv[1:])
work.mkdir()
for name in ["home","workspace","CODEX","CLAUDE","PENGUIN","DSH","audit","frozen"]:
    (work/name).mkdir()
ctx=dataset(["context"])["context"]
assert hashlib.sha256(ctx.encode()).hexdigest()==PROTOCOL["context_sha256"]
heading,*facts=ctx.splitlines()
assert [int(re.match(r'^(\d+)\. ',s)[1]) for s in facts]==list(range(455))
raws=[dict(type="session_meta",payload=dict(session_id=SOURCE,workspace=str(work/"workspace")))]
for i,s in enumerate(facts):
    when=datetime(2000,1,1,tzinfo=timezone.utc)+timedelta(seconds=i)
    raws.append(dict(type="model_msg",timestamp=when.isoformat(),payload=dict(type="message",role="benchmark_source",text=s)))
(work/"PENGUIN/source.jsonl").write_bytes("".join(compact(r)+"\r\n" for r in raws).encode())
script=work/"inventory.mjs"
script.write_text("""export default ({sql,resolve})=>sql("SELECT stable_ref,speaker FROM records WHERE kind='message' ORDER BY start").map(r=>({...r,raw:resolve(r.stable_ref).toString('utf8')}));""")
imported=run(["node",runner,script],work); rows=required(imported)
assert [json.loads(r["raw"]) for r in rows]==raws[1:]
mapping=[dict(number=i,ref=r["stable_ref"],speaker=r["speaker"],line=facts[i],raw_sha256=hashlib.sha256(r["raw"].encode()).hexdigest()) for i,r in enumerate(rows)]
save(work/"mapping.json",mapping)
save(work/"allowed.json",{r["ref"]:r["line"] for r in mapping})
live,=(work/"data/projects").glob("*/history.sqlite")
history=work/"frozen/history.sqlite"
def snapshot(src,dst):
    with sqlite3.connect(src.as_uri()+"?mode=ro",uri=True) as a, sqlite3.connect(dst) as b:
        a.backup(b);b.execute("PRAGMA journal_mode=DELETE")
snapshot(live,history);history.chmod(0o444)
before=sha(history)
graph=work/"graph.sqlite";cli=runner.parent/"cli.js"
flags=["--history",history,"--graph",graph]
m1=run(["node",cli,"graph","build",*flags],work); required(m1)
extra={"PILOT_ALLOWED":str(work/"allowed.json"),"PILOT_KIND":"build","PILOT_AUDIT_DIR":str(work/"audit"),
       "OBELISK_EXTRACT_KEY_FILE":os.environ["PILOT_KEY_FILE"]}
m2=run(["node","--import",HERE/"wire.mjs",cli,"graph","extract",*flags,"--max-calls","128"],work,extra)
m3=None
if m2["code"]==0:
    m3=run(["node",cli,"graph","crystal","sync",*flags],work)
snapshot(graph,work/"frozen/graph.sqlite");(work/"frozen/graph.sqlite").chmod(0o444)
assert before==sha(history)
with sqlite3.connect(graph) as db:
    tables={n for n, in db.execute("select name from sqlite_master where type='table'")}
    counts={t:db.execute("select count(*) from "+t).fetchone()[0] for t in ("evidence","claim_version","graph_relation","extraction_attempt","extraction_cache","crystal_version") if t in tables}
save(work/"build.json",dict(heading=heading,facts=len(facts),historical_time="ordinal only",context_sha256=PROTOCOL["context_sha256"],history_sha256=before,graph_sha256=sha(work/"frozen/graph.sqlite"),ingest_s=imported["elapsed_s"],m1=m1,m2=m2,m3=m3,counts=counts))
print(m2["code"],counts,flush=True)
