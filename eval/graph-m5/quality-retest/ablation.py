"""After-the-fact navigation ablations. Only questions go into the installed worker."""

import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / folder) for folder in ("view-iteration", "quality-acceptance")]
from jobs import read, retest, root
from replay import WRAPPER, compact, digest, measure, pack
from retrieve import SCRIPT


def variant(source, before, after):
    assert source.count(before) == 1, before
    return source.replace(before, after)


def replay(runner, pair, source, questions, name):
    raw = pair / "history.sqlite"
    graph = pair / "graph.sqlite"
    meta = read(retest / "private" / f"{name}-retest-B.manifest.json")
    assert digest(raw.read_bytes()) == meta["history_sha256"]
    assert digest(graph.read_bytes()) == meta["graph_sha256"]
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        for file in (raw, graph):
            shutil.copyfile(file, work / file.name)
        worker = work / "ablation.mjs"
        worker.write_text(
            variant(source, "export default function research", "function research") + WRAPPER
        )
        query = compact([r["question"] for r in questions])
        batch = json.loads(
            subprocess.check_output(
                ["node", runner, "--graph", work / raw.name, worker, "--", query], cwd=work
            )
        )
        result = {}
        with closing(sqlite3.connect((work / raw.name).as_uri() + "?mode=ro", uri=True)) as db:
            for r, item in zip(questions, batch, strict=True):
                m = measure(item, db, name == "mab")
                text, items = pack(item["report"]["evidence"], name == "mab")
                row = {"route": m["route"], "read": m["read"], "context_sha256": m["context_sha256"]}
                if name == "mab":
                    row["facts"] = [int(x["text"].partition(".")[0]) for x in items]
                    row["graph"] = [int(x["text"].partition(".")[0]) for x in items if "link" in x]
                else:
                    row["migration"] = "We just migrated to a new framework, Veltrion." in text
                result[r["source_id"]] = row
        return result


def main(runner, baseline, pair):
    def script(path):
        return (path.parents[1] / "examples/research.mjs").read_text()

    old = script(baseline)
    new = script(runner)
    assert digest(old.encode()) == read(HERE.parent / "view-iteration/results.json")["script_sha256"]
    assert digest(new.encode()) == SCRIPT
    cases = {r["id"]: r["chain"] for r in read(HERE / "diagnosis.json")["traces"]}
    questions = [r for r in read(root / "private" / "mab.public.json") if r["source_id"] in cases]
    assert len(questions) == 9
    variants = {
        "baseline": old,
        "more_depth": variant(old, "p.depth<2", "p.depth<4"),
        "no_lexical_filter": variant(old, "p.depth=0 OR EXISTS", "1 OR EXISTS"),
        "depth_and_no_filter": variant(
            variant(old, "p.depth<2", "p.depth<4"), "p.depth=0 OR EXISTS", "1 OR EXISTS"
        ),
        "no_subject_lookup": variant(
            new, "Number(!!named.length && !extensive && status.validator >= 12)", "0"
        ),
        "new": new,
    }
    out = {}
    for label, source in variants.items():
        raw = replay(runner, pair, source, questions, "mab")
        for key, r in raw.items():
            r["missing"] = sorted(set(cases[key]) - set(r.pop("facts")))
            r["missing_graph"] = sorted(set(cases[key]) - set(r.pop("graph")))
        if label in ("baseline", "new"):
            path = (
                root / "private/mab-previous-B.manifest.json"
                if label == "baseline"
                else retest / "private/mab-retest-B.manifest.json"
            )
            for q in read(path)["rows"]:
                if q["source_id"] in cases:
                    assert all(
                        raw[q["source_id"]][k] == q[k] for k in ("route", "read", "context_sha256")
                    )
        out[label] = raw
        print(label, [k.split("_")[-1] for k, r in raw.items() if not r["missing"]])
    name = "sw001-after"
    tests = [r for r in read(root / "private" / f"{name}.public.json") if r["index"] == 5]
    for label, source in {
        "no_dependency_topic": variant(
            new, "if (conditions.length && anchorTime", "if (false && anchorTime"
        ),
        "with_dependency_topic": new,
    }.items():
        out[label] = replay(runner, root / "fresh" / name, source, tests, name)
        print(label, next(iter(out[label].values()))["migration"])
    (HERE / "ablation.json").write_text(json.dumps(out, indent=2) + "\n")


if __name__ == "__main__":
    main(*(Path(p).resolve() for p in sys.argv[1:]))
