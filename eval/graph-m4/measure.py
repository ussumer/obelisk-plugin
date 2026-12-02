"""Reproduce the registered comparison using a freshly installed Penguin Skill."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

import tiktoken

HERE = Path(__file__).resolve().parent
ENC = tiktoken.get_encoding("o200k_base")
def units(text):
    return dict(bytes=len(text.encode("utf-8")), tokens=len(ENC.encode_ordinary(text)))

def compact(x):
    return json.dumps(x, ensure_ascii=False, separators=(",", ":"))

def measure(report):
    costs = [dict(tool=c["tool"], **units(compact(c["output"]))) for c in report["calls"]]
    stages = {}
    for c in costs:
        stage = stages.setdefault(c["tool"], dict(calls=0, bytes=0, tokens=0))
        stage["calls"] += 1
        for key in ("bytes", "tokens"):
            stage[key] += c[key]
    context = units("\n".join(compact(x) for x in report["context"]))
    assert context["tokens"] <= 5000
    return dict(by_call=costs, by_primitive=stages, calls=len(costs),
                read_bytes=sum(c["bytes"] for c in costs), read_tokens=sum(c["tokens"] for c in costs),
                context_bytes=context["bytes"], context_tokens=context["tokens"])

def main(out,runner):
    out.mkdir()  # Fresh scratch only.
    prereg = json.loads((HERE / "registration.json").read_text())
    archive = HERE.parents[1] / prereg["archive"]
    subprocess.run(["tar","xzf",str(archive),"-C",str(out),"summary.json","frozen/11/A/history.sqlite",
                    prereg["control"]],check=True)
    manifest=json.loads((out/"summary.json").read_text())
    snap=next(s for s in manifest["snapshots"] if s["workspace"]=="A" and s["phase"]=="11")
    assert hashlib.sha256((out/"frozen/11/A/history.sqlite").read_bytes()).hexdigest()==snap["sha256"]
    phase=out/"before"
    subprocess.run(["node",HERE/"prepare.mjs",runner,out,"11",phase],check=True,stdout=subprocess.DEVNULL)
    example=runner.parent.parent/"examples/downstream.mjs"
    def installed():
        return json.loads(subprocess.check_output(["node",runner,"--snapshot",phase,example],cwd=out))
    result=installed()
    assert result["mode"]=="graph" and result["phase"]=="11"
    (phase/"graph.sqlite").rename(out/"held-graph.sqlite")
    fallback=installed()
    assert fallback["mode"]=="raw" and fallback["reason"]=="missing_graph"
    control=json.loads((out/prereg["control"]).read_text())
    assert control["calls"]==fallback["calls"] and control["context"]==fallback["context"]
    native={row["ref"]:(loc,row["raw"]) for row,loc in zip(control["context"],control["native_locations"])}
    locations=[native[c["ref"]][0] for c in result["context"]]
    assert set(locations)=={"storage:4","storage:5","replay:1"}
    for c in result["context"]:
        assert c["raw"].encode()==native[c["ref"]][1].encode()
    metrics={k:measure(v) for k,v in [("control",control),("graph",result),("fallback",fallback)]}
    assert all(metrics["control"][k]==v for k,v in control["metrics"].items())
    receipt=dict(registration="9c3ddfd",question=control["question"],workspace="A",phase="11",
                 H=snap["H"],history_sha256=snap["sha256"],encoding=ENC.name,tiktoken=tiktoken.__version__,
                 node=subprocess.check_output(["node","-v"],text=True).strip(),penguin="0.2.20",
                 primitive_metrics=metrics,script_launches={"control":1,"graph":1,"fallback":1},
                 native_locations=locations,control=prereg["control"],graph=result,fallback=fallback,provider_requests=0)
    (out/"receipt.json").write_text(json.dumps(receipt,ensure_ascii=False,indent=2)+"\n")
    print(compact({k:[v["calls"],v["read_bytes"],v["read_tokens"],v["context_tokens"]] for k,v in metrics.items()}))
if __name__=="__main__":
    main(*(Path(a).resolve() for a in sys.argv[1:]))
