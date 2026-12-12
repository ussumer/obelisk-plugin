"""Build blinded reading tasks with the installed Skill. Never load reference answers."""

import argparse
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "view-iteration"))
from replay import WRAPPER, compact, digest, measure, pack

MAB = (
    "Answer the question using only the numbered facts supplied. A higher fact number supersedes a "
    "lower one when they conflict. Combine facts as needed. Return only the short answer, without "
    "explanation. If the facts are insufficient, return UNKNOWN."
)
QA = (
    "Answer using only the historical conversation evidence. Give the requested facts, respect changes "
    "and dates, and say when evidence is insufficient."
)


def main(runner, source, out, name, tag, arm, *, candidate_sha256=None):
    records = json.loads((out / "private" / f"{name}.public.json").read_text())
    baseline = json.loads((HERE.parent / "view-iteration/results.json").read_text())["sets"][name]
    history = source / "history.sqlite"
    graph = source / "graph.sqlite"
    h = digest(history.read_bytes())
    assert h == baseline["history_sha256"], (name, h)
    g = digest(graph.read_bytes()) if arm == "B" else None
    script = (runner.parents[1] / "examples/research.mjs").read_text()
    expected = (
        candidate_sha256
        or json.loads((HERE.parent / "view-iteration/results.json").read_text())["script_sha256"]
    )
    assert digest(script.encode()) == expected
    stem = f"{name}-{tag}-{arm}"
    results = []
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        f = work / "history.sqlite"
        shutil.copyfile(history, f)
        if g:
            shutil.copyfile(graph, work / graph.name)
        worker = work / "meter.mjs"
        worker.write_text(
            script.replace("export default function research", "function research") + WRAPPER
        )
        db = sqlite3.connect(f.as_uri() + "?mode=ro", uri=True)
        for start in range(0, len(records), 10):
            batch = records[start : start + 10]
            query = compact([r["question"] for r in batch])
            retrieved = json.loads(
                subprocess.check_output(["node", runner, "--graph", f, worker, "--", query], cwd=work)
            )
            for row, result in zip(batch, retrieved, strict=True):
                meta = measure(result, db, name == "mab")
                repeat = arm == "A" or (
                    candidate_sha256 is None and (tag == "previous" or name in ["mab", "beam001"])
                )
                if repeat and row["index"] <= baseline["n"]:
                    old = baseline["rows"][row["index"] - 1][arm]
                    assert (meta["read"], meta["context_sha256"]) == (
                        old["read"],
                        old["context_sha256"],
                    ), (stem, row["index"])
                assert (arm == "A") == (meta["route"] == "missing_graph")
                text, selected = pack(result["report"]["evidence"], name == "mab")
                uid = digest((stem + "/" + str(row["index"]) + "/blind-1").encode())[:14]
                task = {
                    "id": uid,
                    "instruction": MAB if name == "mab" else QA,
                    "question": row["question"],
                    "evidence": text,
                }
                prompts = out / "reader"
                prompts.mkdir(exist_ok=True)
                path = prompts / f"{uid}.json"
                if path.exists():
                    assert json.loads(path.read_text()) == task
                else:
                    path.write_text(compact(task))
                results.append(
                    dict(
                        row,
                        arm=arm,
                        tag=tag,
                        uid=uid,
                        **meta,
                        graph_status="fallback" if not g else "ready",
                        graph_refs=[r["ref"] for r in selected if "link" in r],
                    )
                )
        db.close()
        assert digest(f.read_bytes()) == h and (
            g is None or digest((work / graph.name).read_bytes()) == g
        )
    assert digest(history.read_bytes()) == h and (g is None or digest(graph.read_bytes()) == g)
    meta = {
        "history_sha256": h,
        "graph_sha256": g,
        "script_sha256": digest(script.encode()),
        "rows": results,
    }
    (out / "private" / (stem + ".manifest.json")).write_text(
        json.dumps(meta, indent=1, ensure_ascii=False)
    )
    print(stem, len(results), sum(r["read"] for r in results), sum(r["context_tokens"] for r in results))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for arg in ("runner", "source", "out"):
        parser.add_argument(arg, type=Path)
    for arg in ("name", "tag", "arm"):
        parser.add_argument(arg)
    a = parser.parse_args()
    main(a.runner.resolve(), a.source.resolve(), a.out.resolve(), a.name, a.tag, a.arm)
