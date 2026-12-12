"""Offline paired retrieval. No provider, answer, gold or judge enters the query worker."""
import argparse
import hashlib
import json
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
from pathlib import Path

import tiktoken

HERE = Path(__file__).resolve().parent
ENC = tiktoken.get_encoding("o200k_base")


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def tokens(text):
    return len(ENC.encode_ordinary(text))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pack(rows, numbered):
    def render(items):
        if numbered:
            items = sorted(items, key=lambda row: int(row["text"].split(".", 1)[0]))
        return "\n".join(row["text"] for row in items)

    selected = []
    for row in rows:
        if tokens(render(selected + [row])) > 5000:
            if not selected:
                return ENC.decode(ENC.encode_ordinary(row["text"])[:5000]), [row]
            break
        selected.append(row)
    return render(selected), selected


def measure(result, raw, numbered):
    report, calls = result["report"], result["calls"]
    cost = {}
    for tool, output in calls:
        cost[tool] = cost.get(tool, 0) + tokens(compact(output))
    for row in report["evidence"]:
        record, sha = raw.execute("SELECT raw,sha256 FROM records WHERE stable_ref=?", [row["ref"]]).fetchone()
        assert sha == digest(record) and json.loads(record)["payload"]["text"] == row["text"]
    text, selected = pack(report["evidence"], numbered)
    assert tokens(text) <= 5000 and len(calls) <= 96
    return dict(read=sum(cost.values()), by_primitive=cost, calls=len(calls), route=report["reason"],
                candidates=len(report["evidence"]), context_tokens=tokens(text),
                context_sha256=digest(text.encode()), refs=[r["ref"] for r in selected],
                graph_in_context=sum("link" in r for r in selected))


# Development-only checks applied after both arms finish. These are native
# fact numbers and literal witnesses, never answer or judge scores.
def diagnose(name, rows, source):
    facts = [[175,450], [417,389], [418,348,179], [419,321], [369,453],
             [275,319], [366,234], [441,127]]
    db = sqlite3.connect((source / "history.sqlite").resolve().as_uri() + "?mode=ro", uri=True)
    try:
        def messages(refs):
            for ref in refs:
                raw = db.execute("SELECT raw FROM records WHERE stable_ref=?", [ref]).fetchone()[0]
                yield json.loads(raw)["payload"]["text"]

        for row in rows:
            i = row["index"]
            if name == "mab":
                expected = facts[i-1]
                row["required_fact_numbers"] = expected
                selections = {arm: row[arm]["refs"] for arm in "AB"}
                old = source / f"B{i:02}.json"
                if old.exists():
                    selections["old_B"] = json.loads(old.read_text(encoding="utf-8-sig"))["evidence_refs"]
                row["missing_fact_numbers"] = {
                    arm: sorted(set(expected) - {int(s.split(".",1)[0]) for s in messages(refs)})
                    for arm,refs in selections.items()}
            elif name != "sw001-before":
                witness = (["March 29"] if i == 1 else ["250ms"]) if name == "beam001" else {
                    1: ["April 11", "May 23", "June 20"],
                    2: ["Quorix Forge", "We just migrated to a new framework, Veltrion"],
                    3: ["quorix forge --target prod", "We just migrated to a new framework, Veltrion"],
                    4: ["single-app with /src and /lib", "We just migrated to a new framework, Veltrion"],
                    5: ["tarvex verify --integration", "We use Tarvex Verify for testing",
                        "We just migrated to a new framework, Veltrion"],
                    6: ["Please delete that from your memory"],
                    7: ["#aurora-dev"],
                    8: ["OutOfMemoryError: Java heap space"],
                }[i]
                row["witnesses"] = witness
                for arm in "AB":
                    text = "\n".join(messages(row[arm]["refs"]))
                    row[arm]["witnesses_present"] = [s in text for s in witness]
    finally:
        db.close()


# No changes to the installed script. Capture every tool return, including raw
# envelopes, before any application-side projection or deduplication.
WRAPPER = """
export default (api,[encoded])=>JSON.parse(encoded).map(question=>{
  const calls=[];
  function meter(obj) {
    return Object.fromEntries(Object.entries(obj).map(([name,fn])=>[name,
      typeof fn!=='function'?fn:(...args)=>{
        const result=fn(...args);
        calls.push([name, name==='resolve'?result.toString('utf8'):result]);
        return result;
      }]));
  }
  const report = research({...meter(api),graph:api.graph && meter(api.graph)},[question]);
  return {report,calls};
});
"""


def paired(runner, worker, work, name, source, receipts, legacy):
    history = source / "history.sqlite"
    graph = source / "graph.sqlite"
    history_sha, graph_sha = digest(history.read_bytes()), digest(graph.read_bytes())
    questions = [receipt["question"] for receipt in receipts]
    replay = work / name / "upgrade"
    replay.mkdir(parents=True)
    for path in (history,graph):
        shutil.copyfile(path, replay / path.name)
    upgrade = json.loads(subprocess.check_output(
        ["node", HERE / "revalidate.mjs", runner, replay], cwd=replay))
    assert digest((replay / history.name).read_bytes()) == history_sha
    selected = replay / graph.name if upgrade["published"] else graph
    selected_sha = digest(selected.read_bytes())
    arms = []
    for arm in "AB":
        target = work / name / arm
        target.mkdir(parents=True)
        f = target / history.name
        shutil.copyfile(history, f)
        if arm == "B":
            shutil.copyfile(selected, target / graph.name)
        result = json.loads(subprocess.check_output(
            ["node", runner, "--graph", f, worker, "--", compact(questions)], cwd=target))
        assert len(result) == len(receipts)
        assert digest(f.read_bytes()) == history_sha
        if arm == "B":
            assert digest((target / graph.name).read_bytes()) == selected_sha
        db = sqlite3.connect(f.as_uri() + "?mode=ro", uri=True)
        try:
            arms.append([measure(r, db, name == "mab") for r in result])
        finally:
            db.close()
    assert digest(history.read_bytes()) == history_sha and digest(graph.read_bytes()) == graph_sha
    rows = []
    for i, (a, b, prior) in enumerate(zip(*arms, receipts, strict=True), 1):
        if legacy:
            assert a["context_sha256"] == digest(prior["context"].encode()) and a["read"] == prior["read_tokens"]
        rows.append(dict(index=i, A=a, B=b, same_context=a["context_sha256"] == b["context_sha256"],
                         retained=len(set(a["refs"]) & set(b["refs"])), control_size=len(a["refs"])))
    diagnose(name, rows, source)
    for row in rows:
        for arm in "AB":
            row[arm]["refs_sha256"] = digest(compact(row[arm].pop("refs")).encode())
    reads = [sum(r["read"] for r in arm) for arm in arms]
    return dict(history_sha256=history_sha, source_graph_sha256=graph_sha, upgrade=upgrade,
                query_graph_sha256=selected_sha, n=len(rows), reads=reads,
                saving=1 - reads[1] / reads[0] if reads[0] else None, rows=rows)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("runner", type=Path, help="installed scripts/query.mjs")
    parser.add_argument("out", type=Path)
    parser.add_argument("--compact", type=Path, help="optional local f0e1e36 directories containing pairs and A??.json")
    args = parser.parse_args()
    runner = args.runner.resolve()
    script = (runner.parents[1] / "examples/research.mjs").read_text()
    report = dict(node=subprocess.check_output(["node", "-v"], text=True).strip(), tiktoken=tiktoken.__version__,
                  encoding=ENC.name, script_sha256=digest(script.encode()), provider_calls=0, sets={})
    with tempfile.TemporaryDirectory() as path:
        work = Path(path)
        worker = work / "instrumented.mjs"
        worker.write_text(script.replace("export default function research", "function research") + WRAPPER)
        bundled = HERE.parent / "schema-sw001"
        for archive in [bundled / "evidence.tar.gz", bundled / "paired-qa/receipts.tar.gz"]:
            with tarfile.open(archive) as tar:
                tar.extractall(work, filter="data")
        for name in ["nofiller", "filler32k"]:
            receipts = json.loads((work / "trials" / name / "A/A-retrieval.json").read_text())
            report["sets"][name] = paired(runner, worker, work / "runs", name, work / name, receipts, False)
        if args.compact:
            for name in ["mab", "sw001-before", "sw001-after", "beam001"]:
                source = args.compact / name
                receipts = [json.loads(p.read_text(encoding="utf-8-sig")) for p in sorted(source.glob("A??.json"))]
                assert len(receipts) == {"mab": 8, "sw001-before": 6, "sw001-after": 8, "beam001": 2}[name]
                report["sets"][name] = paired(runner, worker, work / "runs", name, source, receipts, True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    for name, dataset in report["sets"].items():
        print(name, dataset["reads"], round(dataset["saving"] * 100, 1),
              [(r["index"], r["B"]["route"], r["retained"], r["control_size"]) for r in dataset["rows"]])


if __name__ == "__main__":
    main()
