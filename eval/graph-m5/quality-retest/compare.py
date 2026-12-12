"""Verify the repeat and compare scores across readers, evidence and releases."""

import csv
import gzip
import io
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / "quality-acceptance"
sys.path.insert(0, str(BASE))
import collect
from jobs import retest
from score import score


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
    report, flat = collect.summarize(sections)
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
    path = HERE / "transitions.csv"
    if "--collect" in sys.argv:
        path.write_bytes(output.getvalue().encode("utf-8-sig"))
    else:
        assert path.read_text(encoding="utf-8-sig") == output.getvalue().replace("\r\n", "\n")
    return report, flat


if __name__ == "__main__":
    collect.main(HERE, assemble=lambda: collect.join(root=retest, trial="retest"), evaluate=evaluate)
