"""Audit baseline losses against the submitted witnesses. Never imported by retrieval.

python -B diagnose.py --extract PAIRED_MAB_DIR PRIVATE_MANIFEST_DIR
python -B diagnose.py  # verify from the committed diagnostic slice
"""

import gzip
import hashlib
import itertools
import json
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / "quality-acceptance"
sys.path.insert(0, str(BASE))
from score import score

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


def sha(data):
    return hashlib.sha256(data).hexdigest()


def losses():
    archive = json.loads(gzip.decompress((BASE / "receipts.json.gz").read_bytes()))
    rows = [r for r in archive if r["case"] == "mab"]
    ids = {p["source_id"] for p in score(rows)["pairs"] if p["winner"] == "A"}
    return [(a, b) for a, b in zip(rows[:100], rows[100:], strict=True) if a["source_id"] in ids]


def extract(pair, private):
    graph, history = pair / "graph.sqlite", pair / "history.sqlite"
    manifest = read(private / "mab-previous-B.manifest.json")
    assert sha(graph.read_bytes()) == manifest["graph_sha256"]
    assert sha(history.read_bytes()) == manifest["history_sha256"]
    with (
        closing(sqlite3.connect(graph.as_uri() + "?mode=ro", uri=True)) as db,
        closing(sqlite3.connect(history.as_uri() + "?mode=ro", uri=True)) as raw,
    ):
        messages = {
            ref: json.loads(body)["payload"]["text"]
            for ref, body in raw.execute(
                "SELECT stable_ref,raw FROM records JOIN messages ON records.id=messages.rowid"
            )
        }
        by_id = {int(text.partition(".")[0]): ref for ref, text in messages.items()}
        assert len(by_id) == len(messages) == 455
        numbers = {ref: n for n, ref in by_id.items()}
        cases = []
        for a, b in losses():
            r = manifest["rows"][b["index"] - 1]
            assert r["uid"] == b["uid"] and b["graph_sha256"] == manifest["graph_sha256"]
            assert sha(json.dumps(r["refs"], separators=(",", ":")).encode()) == b["refs_sha256"]
            body = "\n".join(messages[ref] for ref in sorted(r["refs"], key=numbers.get))
            assert sha(body.encode()) == b["context_sha256"]
            witness = {}
            for n in dict.fromkeys(a["support"] + b["support"]):
                ref = by_id[n]
                claims = db.execute(
                    """
                    SELECT c.id,c.subject,c.topic,c.statement,s.path,s.excerpt
                    FROM claim_version c JOIN support s ON s.owner=c.id WHERE s.stable_ref=?
                """,
                    [ref],
                ).fetchall()
                assert len(claims) == 1, (n, claims)
                _, subject, topic, statement, path, excerpt = claims[0]
                assert statement == excerpt and statement in messages[ref]
                mentions = [
                    m
                    for (m,) in db.execute(
                        "SELECT DISTINCT literal FROM mention WHERE stable_ref=? AND path=? ORDER BY literal",
                        [ref, path],
                    )
                ]
                witness[str(n)] = {
                    "subject": subject,
                    "topic": topic,
                    "statement": statement,
                    "mentions": mentions,
                }
            cases.append(
                {
                    "id": b["source_id"],
                    "in_context": [numbers[ref] for ref in r["refs"]],
                    "via_graph": [numbers[ref] for ref in r["graph_refs"]],
                    "facts": witness,
                }
            )
        return cases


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


def main():
    if not __debug__:
        raise SystemExit("Diagnosis verification requires assertions. Disable -O and PYTHONOPTIMIZE.")
    path = HERE / "diagnosis.json"
    create = len(sys.argv) > 1 and sys.argv[1] == "--extract"
    cases = extract(*(Path(p).resolve() for p in sys.argv[2:])) if create else read(path)["cases"]
    traces = [explain(a, b, case) for (a, b), case in zip(losses(), cases, strict=True)]
    counts = {
        c: sum(any(c in s["blocked_by"] for s in t["steps"]) for t in traces)
        for c in ("mention", "lexical", "depth")
    }
    result = {"counts": counts, "traces": traces, "cases": cases}
    if create:
        path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    else:
        assert result == read(path)
    print("Overlapping blocks", counts)
    for t in traces:
        print(t["id"], t["missing"], t["first"]["blocked_by"])


if __name__ == "__main__":
    main()
