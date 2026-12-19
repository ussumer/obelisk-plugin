"""Assemble the locked replies, verify provenance, and score without service calls."""

import csv
import gzip
import hashlib
import io
import json
import sys
from pathlib import Path

from jobs import read, root
from judge_jobs import answers
from score import _normalize_answer, score

HERE = Path(__file__).resolve().parent


def sha(b):
    return hashlib.sha256(b).hexdigest()


def join(*, root=root, trial=None):
    replies = answers(root=root)
    grades = answers(True, root)
    expected = set()
    judged = set()
    records = []
    prompt_archive = []
    for name in ("mab", "beam001", "sw001-before", "sw001-after"):
        key = read(root / "private" / f"{name}.gold.json")
        sources = [("previous", "A"), ("previous", "B")]
        if trial is not None:
            sources = [(trial, arm) for arm in "AB"]
        elif name.startswith("sw"):
            sources.append(("fresh", "B"))
        for tag, arm in sources:
            meta = read(root / "private" / f"{name}-{tag}-{arm}.manifest.json")
            for r, ref in zip(meta["rows"], key, strict=True):
                uid = r["uid"]
                assert uid not in expected and all(r[k] == v for k, v in ref.items() if k != "gold")
                expected.add(uid)
                prompt = read(root / "reader" / f"{uid}.json")
                assert prompt["question"] == r["question"]
                assert sha(prompt["evidence"].encode()) == r["context_sha256"]
                question_type = r["case"]
                is_original = r["index"] <= {"beam": 2, "mab": 8, "meme": 8}[question_type]
                value, witness = replies[uid]
                assert value.strip()
                gold = ref["gold"]
                audit = []
                if question_type == "mab":
                    lookup = {int(t.split(".", 1)[0]): t for t in prompt["evidence"].splitlines()}
                    audit = [lookup[n] for n in witness]
                else:
                    assert all(w and w in prompt["evidence"] for w in witness)
                    audit = witness
                    if question_type == "beam" or not gold["task_type"].startswith("ER"):
                        judged.add(uid)
                        r["judge"], r["reason"] = grades[uid]
                r["answer"] = value
                r["pilot"] = is_original
                r["support"] = witness
                if question_type == "mab":
                    norm = _normalize_answer(value)
                    r["literal_support"] = (
                        any(norm in _normalize_answer(line) for line in audit)
                        if value != "UNKNOWN"
                        else None
                    )
                r["gold"] = gold
                r["refs_sha256"] = sha(json.dumps(r.pop("refs"), separators=(",", ":")).encode())
                r["graph_in_context"] = len(r.pop("graph_refs"))
                r.update({k: v for k, v in meta.items() if k != "rows"})
                records.append(r)
                prompt_archive.append(dict(prompt, selected_support=audit))
    assert expected == set(replies) and judged == set(grades)
    assert len(records) == (282 if trial is None else 268)
    (root / "evidence.json.gz").write_bytes(
        gzip.compress(json.dumps(prompt_archive, ensure_ascii=False).encode(), mtime=0)
    )
    return records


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


def main(directory=HERE, *, assemble=join, evaluate=compute):
    if not __debug__:
        raise SystemExit("Receipt verification requires assertions. Disable -O and PYTHONOPTIMIZE.")
    if "--collect" in sys.argv:
        records = assemble()
    else:
        records = json.loads(gzip.decompress((directory / "receipts.json.gz").read_bytes()))
    report, flat = evaluate(records)
    data = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=list(flat[0]))
    writer.writeheader()
    writer.writerows(flat)
    if "--collect" in sys.argv:
        raw = json.dumps(records, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        (directory / "receipts.json.gz").write_bytes(gzip.compress(raw, mtime=0))
        (directory / "summary.json").write_bytes(data.encode())
        (directory / "paired.csv").write_bytes(out.getvalue().encode("utf-8-sig"))
    else:
        assert json.loads(data) == read(directory / "summary.json")
        assert (directory / "paired.csv").read_text(encoding="utf-8-sig") == out.getvalue().replace(
            "\r\n", "\n"
        )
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
    main()
