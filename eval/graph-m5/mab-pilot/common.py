import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import pyarrow.parquet as pq

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
DATA = Path(os.environ.get("PILOT_DATA", "/mnt/c/dev/penguin/benchmarks/memory"))
PROTOCOL = json.loads((HERE / "protocol.json").read_text())
SOURCE = "factconsolidation_mh_6k"
def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
def save(path, data):
    with path.open("x") as f:
        f.write(compact(data) + "\n")
def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f,"sha256").hexdigest()
def dataset(columns):
    reg=json.loads((REPO/"eval/graph-m0/registration.json").read_text())
    for name in ["MemoryAgentBench/code","MemoryAgentBench/datasets/MemoryAgentBench"]:
        assert subprocess.check_output(["git","-C",str(DATA/name),"rev-parse","HEAD"],text=True).strip()==reg["versions"][name]
    name=next(k for k in reg["sha256"] if "Conflict" in k)
    file=DATA/name
    assert sha(file)==reg["sha256"][name]
    rows=pq.read_table(file,columns=["metadata",*columns]).to_pylist()
    row,=[r for r in rows if r["metadata"]["source"]==SOURCE]
    return row
def env_for(work):
    # No user configuration, history roots, or provider credentials in Skill invocations.
    env=dict(PATH=os.environ["PATH"],HOME=str(work/"home"),LANG="C.UTF-8",OBELISK_DATA_HOME=str(work/"data"))
    for s in ["CODEX","CLAUDE","PENGUIN","DSH"]:
        env["OBELISK_"+s+"_ROOT"]=str(work/s)
    return env
def run(args,work,extra=None):
    start=time.perf_counter()
    p=subprocess.run(list(map(str,args)),cwd=work/"workspace",env=env_for(work)|(extra or {}),
                     stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    return dict(code=p.returncode,stdout=p.stdout,stderr=p.stderr,elapsed_s=time.perf_counter()-start)
def required(p):
    if p["code"]: raise RuntimeError(p["stderr"])
    return json.loads(p["stdout"])
