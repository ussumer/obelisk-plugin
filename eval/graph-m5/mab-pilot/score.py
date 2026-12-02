"""Offline scoring/verification. Requires only the pinned dataset, scorer and saved artifacts."""
from common import *
from collect import context_for, cost
import sqlite3
from statistics import mean

def load(path):return json.loads(path.read_text())
def wire(work,kind):
    audit=work/"audit"; rows=[]
    for path in sorted(audit.glob(kind+"-*.request.json")):
        prefix=path.name.removesuffix(".request.json")
        req=load(path);result=audit/(prefix+".response.json")
        assert req["url"]==PROTOCOL["reader"]["endpoint"] and set(req)=={"utc","url","body"}
        if result.exists():
            res=load(result);payload=json.loads(res["body"]) if res["http"]==200 else {}
            rows.append(dict(request=req,body=payload,elapsed_ms=res["elapsed_ms"],http=res["http"]))
        else:
            err=load(audit/(prefix+".error.json"))
            rows.append(dict(request=req,body={},elapsed_ms=err["elapsed_ms"],error=err["error"]))
    return rows
def usage(wires):
    return dict(calls=len(wires),timed_responses=sum(bool(w["body"]) for w in wires),
                elapsed_ms=sum(w["elapsed_ms"] for w in wires),
                **{k:sum(w["body"].get("usage",{}).get(k,0) for w in wires)
                   for k in ("prompt_tokens","completion_tokens","total_tokens")})

def score(work):
    row=dataset(["context","questions","answers"])
    mapping=load(work/"mapping.json")
    original=row["context"].splitlines()[1:]
    assert [m["line"] for m in mapping]==original and [m["number"] for m in mapping]==list(range(455))
    byref={m["ref"]:m for m in mapping}
    build=load(work/"build.json")
    hist=work/"frozen/history.sqlite"; graph=hist.parent/"graph.sqlite"
    assert sha(hist)==build["history_sha256"] and sha(graph)==build["graph_sha256"]
    with sqlite3.connect(hist.as_uri()+"?mode=ro",uri=True) as db:
        for ref,raw in db.execute("select stable_ref,raw from records where kind='message' order by start"):
            assert hashlib.sha256(raw).hexdigest()==byref[ref]["raw_sha256"]
            assert json.loads(raw)["payload"]["text"]==byref[ref]["line"]
    builds=wire(work,"build")
    packet_refs=set()
    for w in builds:
        p=json.loads(w["request"]["body"]["messages"][1]["content"])
        for u in p["evidence"]:
            assert byref[u["ref"]]["line"][u["start"]:u["start"]+len(u["text"])]==u["text"]
            packet_refs.add(u["ref"])
    sys.path.insert(0,str(DATA/"MemoryAgentBench/code/utils"))
    from eval_other_utils import post_process
    result=[]; all_wires={"A":[],"B":[]}
    for n in range(1,9):
        question=row["questions"][n];gold=row["answers"][n];id=row["metadata"]["qa_pair_ids"][n]
        out=dict(id=id,question=question,gold=gold)
        for arm in "AB":
            label=f"{n:02d}-{arm}";base=work/"trials"
            trial=load(base/(label+".json"));read=load(base/(label+".prediction.json"))
            assert trial["question"]==question and trial["id"]==id
            chosen,text=context_for(trial["candidates"])
            assert chosen==trial["context"] and text==trial["context_text"] and cost(text)==trial["context_cost"]
            assert len(trial["trace"])<=96 and cost(text)["tokens"]<=5000
            assert trial["read_costs"]==[dict(tool=c["tool"],**cost(compact(c["output"]))) for c in trial["trace"]]
            for c in trial["trace"]:
                if c["tool"]=="resolve":
                    assert hashlib.sha256(c["output"].encode()).hexdigest()==byref[c["args"][0]]["raw_sha256"]
            calls=wire(work,label)
            if not trial["error"]:
                assert len(calls)==1
                req=calls[0]["request"]["body"]
                assert req==load(base/(label+".body.json"))
                assert req["messages"]==[dict(role="system",content=PROTOCOL["reader"]["system"]),
                                         dict(role="user",content=PROTOCOL["reader"]["user_format"].replace("{lines}",text).replace("{question}",question))]
                if not read["failure"]:assert calls[0]["body"]["choices"][0]["message"]["content"].strip()==read["prediction"]
            assert all(m["line"]==byref[m["ref"]]["line"] for m in chosen)
            all_wires[arm].extend(calls)
            scores,_=post_process({"output":read["prediction"]},gold,{"sub_dataset":SOURCE})
            if read["failure"]:assert not read["prediction"] and not scores["substring_exact_match"]
            out[arm]=dict(prediction=read["prediction"],failure=read["failure"],metrics=scores,reader=usage(calls),
                          primitive_calls=len(trial["trace"]),read_bytes=trial["read_bytes"],read_tokens=trial["read_tokens"],
                          context_bytes=cost(text)["bytes"],context_tokens=cost(text)["tokens"],fact_numbers=[byref[m["ref"]]["number"] for m in chosen],
                          context_truncated=trial["context_truncated"],retrieval_s=trial["retrieval_s"],graphStatus=trial["graphStatus"],
                          graph_fact_numbers=[byref[r]["number"] for r in trial["graphRefs"]])
        out["same_context"]=out["A"]["fact_numbers"]==out["B"]["fact_numbers"]
        result.append(out)
    summary={}
    for arm in "AB":
        summary[arm]=dict(reader=usage(all_wires[arm]),**{k:sum(r[arm][k] for r in result) for k in ["primitive_calls","read_bytes","read_tokens","context_bytes","context_tokens","retrieval_s"]},
                          averages={k:mean(r[arm]["metrics"][k] for r in result) for k in result[0][arm]["metrics"]},
                          failures=sum(r[arm]["failure"] is not None for r in result),
                          retrieval_over_5000=sum(r[arm]["read_tokens"]>5000 for r in result),
                          clipped_contexts=sum(r[arm]["context_truncated"] for r in result))
    primary="substring_exact_match"
    paired={pair:[r["id"] for r in result if f'{int(r["A"]["metrics"][primary])}{int(r["B"]["metrics"][primary])}'==pair] for pair in ["00","01","10","11"]}
    return dict(source=SOURCE,protocol="47cffdd",metric_correction="0a9d69d",primary_metric=primary,build=usage(builds),build_distinct_facts_offered=len(packet_refs),arms=summary,paired=paired,rows=result)
if __name__=="__main__":
    work=Path(sys.argv[1]).resolve()
    result=score(work)
    if len(sys.argv)>2:
        assert result==load(Path(sys.argv[2]));print("Verified 455 facts, both archives, retrieval outputs, contexts, requests, predictions and official scores.")
    else:print(json.dumps(result,indent=2,ensure_ascii=False))
