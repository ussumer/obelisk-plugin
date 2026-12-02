from common import *
import tiktoken
enc=tiktoken.get_encoding("o200k_base")
def cost(text):
    return dict(bytes=len(text.encode()),tokens=len(enc.encode_ordinary(text)))
def context_for(candidates):
    chosen=[]
    for x in candidates:
        candidate=chosen+[x]
        text="\n".join(y["line"] for y in sorted(candidate,key=lambda y:int(y["line"].split(".",1)[0])))
        if cost(text)["tokens"]>5000: break
        chosen=candidate
    chosen.sort(key=lambda y:int(y["line"].split(".",1)[0]))
    return chosen,"\n".join(x["line"] for x in chosen)
def collect(work,runner):
    row=dataset(["questions"])
    mapping={x["ref"]:x for x in json.loads((work/"mapping.json").read_text())}
    build=json.loads((work/"build.json").read_text())
    history=work/"frozen/history.sqlite";graph=history.parent/"graph.sqlite"
    assert sha(history)==build["history_sha256"] and sha(graph)==build["graph_sha256"]
    output=work/"trials";output.mkdir()
    func=(HERE/"retrieve.mjs").read_text().replace("export function retrieve","function retrieve",1)
    for n in range(1,9):
        id=row["metadata"]["qa_pair_ids"][n]; assert id==SOURCE+"_no"+str(n)
        question=row["questions"][n]
        for arm in "AB":
            label=f"{n:02d}-{arm}"
            script=work/"retrieval.mjs"
            script.write_text(func+"\nexport default api=>retrieve(api,"+compact(question)+");\n")
            start=time.perf_counter()
            resp=run(["node",runner,*(["--graph"] if arm=="B" else []),history,script],work)
            trial=dict(id=id,arm=arm,question=question,retrieval_s=resp["elapsed_s"],error=None)
            if resp["code"]:
                trial.update(error=resp["stderr"],trace=[],candidates=[],context=[],context_text="",graphStatus=None,graphRefs=[])
            else:
                result=required(resp);trial.update(result)
                for x in result["candidates"]:
                    assert mapping[x["ref"]]["line"]==x["line"]
                for call in result["trace"]:
                    if call["tool"]=="resolve":
                        assert hashlib.sha256(call["output"].encode()).hexdigest()==mapping[call["args"][0]]["raw_sha256"]
                chosen,text=context_for(result["candidates"])
                trial.update(context=chosen,context_text=text)
            costs=[dict(tool=c["tool"],**cost(compact(c["output"]))) for c in trial["trace"]]
            trial.update(read_costs=costs,read_tokens=sum(c["tokens"] for c in costs),read_bytes=sum(c["bytes"] for c in costs),
                         context_cost=cost(trial["context_text"]),context_truncated=len(trial["context"])<len(trial["candidates"]))
            save(output/(label+".json"),trial)
            syscfg=PROTOCOL["reader"]
            user=syscfg["user_format"].replace("{lines}",trial["context_text"]).replace("{question}",question)
            body={k:syscfg[k] for k in ["model","temperature","thinking","max_tokens"]}
            body["messages"]=[dict(role="system",content=syscfg["system"]),dict(role="user",content=user)]
            save(output/(label+".body.json"),body)
    assert sha(history)==build["history_sha256"] and sha(graph)==build["graph_sha256"]
if __name__=="__main__":collect(*(Path(s).resolve() for s in sys.argv[1:]))
