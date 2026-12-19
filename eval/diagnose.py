"""Verify the nine lost MAB evidence chains against the recorded baseline."""

import gzip
import itertools
import json
import re
from pathlib import Path

from score import score

HERE = Path(__file__).resolve().parent
BASE = HERE / "baseline"

# Same exclusions as the baseline example. The nine questions are English.
STOP = {
    "a",
    "an",
    "the",
    "who",
    "what",
    "which",
    "whose",
    "where",
    "when",
    "how",
    "is",
    "are",
    "was",
    "were",
    "did",
    "does",
    "do",
    "has",
    "have",
    "had",
    "be",
    "been",
    "in",
    "on",
    "of",
    "as",
    "for",
    "at",
    "with",
    "by",
    "to",
    "from",
    "and",
    "or",
    "that",
    "this",
    "person",
    "name",
    "current",
    "currently",
    "according",
    "facts",
    "fact",
    "listed",
    "list",
    "our",
    "my",
    "i",
    "we",
    "you",
    "your",
    "us",
    "s",
    "ve",
    "me",
    "tell",
    "please",
    "it",
    "there",
    "they",
    "can",
    "could",
    "should",
}


def read(p):
    return json.loads(p.read_text(encoding="utf-8"))


def losses():
    archive = json.loads(gzip.decompress((BASE / "receipts.json.gz").read_bytes()))
    rows = [r for r in archive if r["case"] == "mab"]
    ids = {p["source_id"] for p in score(rows)["pairs"] if p["winner"] == "A"}
    return [(a, b) for a, b in zip(rows[:100], rows[100:], strict=True) if a["source_id"] in ids]


def explain(a, b, case):
    assert a["source_id"] == b["source_id"] == case["id"]
    words = [s for s in re.findall(r"[a-z0-9]+", a["question"].lower()) if s not in STOP]
    keys = [s for s in dict.fromkeys(words) if len(s) >= 3]
    chain = a["support"]
    facts = case["facts"]
    gaps = [n for n in chain if n not in case["in_context"]]
    assert gaps and chain[0] in case["via_graph"] and b["route"] == "focused"
    steps = []
    for hop, (src, dst) in enumerate(itertools.pairwise(chain), 1):
        c, n = facts[str(src)], facts[str(dst)]
        subject = n["subject"]
        literal = any(x.lower() == subject.lower() and x in c["statement"] for x in c["mentions"])
        assert subject.lower() in c["statement"].lower()
        overlap = any(k in n["topic"].lower() or k in n["statement"].lower() for k in keys)
        # Test each predicate on that specific path, including the suffix
        # beyond its first break. This does not simulate global ranking.
        causes = []
        if not literal:
            causes.append("mention")
        if hop > 1 and not overlap:
            causes.append("lexical")
        if hop > 2:
            causes.append("depth")
        steps.append({"from": src, "to": dst, "via": subject, "hop": hop, "blocked_by": causes})
    first = next(s for s in steps if s["blocked_by"])
    assert first["to"] == gaps[0]
    return {
        "id": case["id"],
        "A": a["answer"],
        "B": b["answer"],
        "chain": chain,
        "missing": gaps,
        "first": first,
        "steps": steps,
    }


def verify_diagnosis():
    path = HERE / "retest" / "diagnosis.json"
    cases = read(path)["cases"]
    traces = [explain(a, b, case) for (a, b), case in zip(losses(), cases, strict=True)]
    counts = {
        c: sum(any(c in s["blocked_by"] for s in t["steps"]) for t in traces)
        for c in ("mention", "lexical", "depth")
    }
    result = {"counts": counts, "traces": traces, "cases": cases}
    assert result == read(path)
    print("Overlapping blocks", counts)
