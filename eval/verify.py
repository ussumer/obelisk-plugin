"""Verify the two archived runs and their paired transitions without model calls."""

import csv
import gzip
import io
import json
from pathlib import Path

from score import score
from diagnose import verify_diagnosis

HERE = Path(__file__).resolve().parent
BASE = HERE / "baseline"
RETEST = HERE / "retest"


def compute(records):
    assert len(records) == len({r["uid"] for r in records}) == 282
    main = [r for r in records if r["case"] != "meme" or r["arm"] == "A" or r["tag"] == "fresh"]
    previous = [r for r in records if r["case"] == "meme" and r["tag"] == "previous"]
    holdout = [r for r in main if not r["pilot"]]
    pilot = [r for r in main if r["pilot"]]
    assert [len(v) for v in [main, previous, holdout, pilot]] == [268, 28, 220, 48]
    sections = {"main": main, "extra": holdout, "pilot": pilot, "previous": previous}
    return summarize(sections)


def summarize(sections):
    report = {}
    flat = []
    for label, rows in sections.items():
        result = score(rows)
        index = {(r["case"], r["set"], r["phase"], r["index"], r["arm"]): r for r in rows}

        def lookup(p, arm, index=index):
            return index[p["case"], p["set"], p["phase"], p["index"], arm]

        for group in result["groups"]:
            pairs = [
                p for p in result["pairs"] if all(p[k] == group[k] for k in ("case", "set", "phase"))
            ]
            for arm in "AB":
                side = [lookup(p, arm) for p in pairs]
                group[arm].update(
                    read=sum(s["read"] for s in side),
                    context_tokens=sum(s["context_tokens"] for s in side),
                    graph_in_context=sum(s["graph_in_context"] > 0 for s in side),
                )
            group.update(
                saving=1 - group["B"]["read"] / group["A"]["read"],
                more_reads=sum(lookup(p, "B")["read"] > lookup(p, "A")["read"] for p in pairs),
                same_context=sum(
                    lookup(p, "B")["context_sha256"] == lookup(p, "A")["context_sha256"] for p in pairs
                ),
            )
        if label in ("main", "previous"):
            for p in result["pairs"]:
                a, b = (lookup(p, k) for k in "AB")
                row = {
                    "run": label,
                    "case": p["case"],
                    "phase": p["phase"],
                    "id": a["source_id"],
                    "pilot": a["pilot"],
                    "category": p.get("task", p.get("category", "CR")),
                    "question": p["question"],
                    "winner": p["winner"],
                    "same_context": a["context_sha256"] == b["context_sha256"],
                }
                for arm, r in zip("AB", (a, b)):
                    for k in ("score", "raw"):
                        row[arm + "_" + k] = p[arm][k]
                    for k in ("answer", "read", "context_tokens", "route", "support", "reason"):
                        row[arm + "_" + k] = r.get(k, "")
                flat.append(row)
        report[label] = {k: v for k, v in result.items() if k != "pairs"}
    return report, flat


def key(r):
    return r["case"], r["set"], r["phase"], r["source_id"]


def transition(r, t):
    return "up" if r < t else "down" if r > t else "tied"


def relabel(rows, arm, label):
    return [dict(r, arm=label) for r in rows if r["arm"] == arm]


def evaluate(rows):
    assert len(rows) == len({r["uid"] for r in rows}) == 268
    assert all(r["tag"] == "retest" and r["calls"] <= 96 and r["context_tokens"] <= 5000 for r in rows)
    old = [
        r
        for r in json.loads(gzip.decompress((BASE / "receipts.json.gz").read_bytes()))
        if r["case"] != "meme" or r["arm"] == "A" or r["tag"] == "fresh"
    ]
    assert len(old) == len(rows)
    for a, b in zip(old, rows, strict=True):
        assert all(
            a[k] == b[k]
            for k in (
                "question",
                "source_id",
                "gold",
                "history_sha256",
                "graph_sha256",
                "arm",
                "phase",
                "index",
                "pilot",
            )
        )
        assert a["script_sha256"] != b["script_sha256"] and a["uid"] != b["uid"]
        if a["arm"] == "A":
            assert all(
                a[k] == b[k] for k in ("read", "by_primitive", "calls", "context_sha256", "refs_sha256")
            )
    sections = {
        "main": rows,
        "extra": [r for r in rows if not r["pilot"]],
        "pilot": [r for r in rows if r["pilot"]],
        "baseline_A_vs_retest_B": relabel(old, "A", "A") + relabel(rows, "B", "B"),
        "baseline_B_vs_retest_B": relabel(old, "B", "A") + relabel(rows, "B", "B"),
        "baseline_A_vs_retest_A": relabel(old, "A", "A") + relabel(rows, "A", "B"),
    }
    report, flat = summarize(sections)
    output = io.StringIO()
    prior = {(key(r), r["arm"]): r for r in old}
    current = {(key(r), r["arm"]): r for r in rows}
    writer = None
    for p, q in zip(score(old)["pairs"], score(rows)["pairs"], strict=True):
        k = key(q)
        assert k == key(p)
        x, y = p["A"]["score"], p["B"]["score"]
        a, b = q["A"]["score"], q["B"]["score"]
        entry = {
            "case": q["case"],
            "phase": q["phase"],
            "id": q["source_id"],
            "A1": x,
            "B1": y,
            "A2": a,
            "B2": b,
            "AB1": transition(x, y),
            "AB2": transition(a, b),
            "A1_B2": transition(x, b),
            "B1_B2": transition(y, b),
            "A1_A2": transition(x, a),
            "same_B": prior[k, "B"]["context_sha256"] == current[k, "B"]["context_sha256"],
            "same_AB2": current[k, "A"]["context_sha256"] == current[k, "B"]["context_sha256"],
            "A_read": current[k, "A"]["read"],
            "B1_read": prior[k, "B"]["read"],
            "B2_read": current[k, "B"]["read"],
        }
        if writer is None:
            writer = csv.DictWriter(output, fieldnames=list(entry))
            writer.writeheader()
        writer.writerow(entry)
    path = RETEST / "transitions.csv"
    assert path.read_text(encoding="utf-8-sig") == output.getvalue().replace("\r\n", "\n")
    return report, flat


def verify(directory, evaluate):
    records = json.loads(gzip.decompress((directory / "receipts.json.gz").read_bytes()))
    report, flat = evaluate(records)
    assert report == json.loads((directory / "summary.json").read_text(encoding="utf-8"))
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=list(flat[0]))
    writer.writeheader()
    writer.writerows(flat)
    assert (directory / "paired.csv").read_text(encoding="utf-8-sig") == out.getvalue().replace("\r\n", "\n")
    print(directory.name, len(records), "responses verified")
    for label, res in report.items():
        print(label)
        for g in res["groups"]:
            print(
                g["case"],
                g["phase"],
                g["n"],
                [round(g[k]["accuracy"], 5) for k in "AB"],
                g["up"],
                g["down"],
                g["tied"],
                round(g["saving"], 5),
            )
        for name, v in res["meme"].items():
            print(name, "macro", [round(v[k]["macro"], 5) for k in "AB"])


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Receipt verification requires assertions. Disable -O and PYTHONOPTIMIZE.")
    verify(BASE, compute)
    verify_diagnosis()
    verify(RETEST, evaluate)
