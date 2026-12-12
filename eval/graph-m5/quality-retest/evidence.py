"""Audit locked retrieval outputs after generation. Do not use this analysis for candidate ranking."""

import gzip
import hashlib
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / "quality-acceptance"
sys.path.insert(0, str(BASE))
from jobs import load, read, retest
from score import score


def main(db_path):
    prior = json.loads(gzip.decompress((BASE / "receipts.json.gz").read_bytes()))
    mab = [r for r in prior if r["case"] == "mab"]
    old = {(r["source_id"], r["arm"]): r for r in mab}
    manifest = read(retest / "private" / "mab-retest-B.manifest.json")
    assert hashlib.sha256(db_path.read_bytes()).hexdigest() == manifest["history_sha256"]
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as db:
        raw = dict(
            db.execute("SELECT stable_ref,body FROM messages JOIN records ON records.id=messages.rowid")
        )
    numbers = {ref: int(body.partition(".")[0]) for ref, body in raw.items()}
    assert sorted(numbers.values()) == list(range(455))
    audit = []
    matched = {a: 0 for a in "AB"}
    total = {a: 0 for a in "AB"}
    for p, r in zip(score(mab)["pairs"], manifest["rows"], strict=True):
        assert p["source_id"] == r["source_id"]
        refs = r["refs"]
        text = "\n".join(raw[ref] for ref in sorted(refs, key=numbers.get))
        assert hashlib.sha256(text.encode()).hexdigest() == r["context_sha256"]
        shown = {numbers[ref] for ref in refs}
        linked = {numbers[ref] for ref in r["graph_refs"]}
        assert linked.issubset(shown)
        for arm in "AB":
            previous = old[p["source_id"], arm]
            if p[arm]["score"]:
                total[arm] += 1
                matched[arm] += set(previous["support"]).issubset(shown)
        if p["winner"] == "A":
            chain = old[p["source_id"], "A"]["support"]
            audit.append(
                {
                    "id": r["source_id"],
                    "required": chain,
                    "via_graph": sorted(linked),
                    "all": sorted(shown),
                    "missing": [n for n in chain if n not in shown],
                    "from_raw_only": [n for n in chain if n not in linked and n in shown],
                    "route": r["route"],
                    "read": r["read"],
                    "context_tokens": r["context_tokens"],
                }
            )
    assert len(audit) == 9
    migration = "We just migrated to a new framework, Veltrion."

    def includes(r):
        prompt = read(retest / "reader" / (r["uid"] + ".json"))
        assert hashlib.sha256(prompt["evidence"].encode()).hexdigest() == r["context_sha256"]
        return migration in prompt["evidence"]

    visible = {
        phase: [r["source_id"] for r in load("sw001-" + phase, "retest", "B", retest) if includes(r)]
        for phase in ("before", "after")
    }
    assert not visible["before"]
    result = {
        "MAB_previous_correct": total,
        "MAB_retained_support": matched,
        "MAB_trace": audit,
        "MEME_visible_migration": visible,
    }
    print(total, matched)
    for t in audit:
        print(t["id"], t["missing"], t["from_raw_only"], t["route"])
    print(visible)
    (HERE / "evidence.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
