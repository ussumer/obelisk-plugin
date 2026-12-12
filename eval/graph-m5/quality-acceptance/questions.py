"""Separate the original benchmark references from the text sent to the reader."""

import argparse
import ast
import json
from pathlib import Path

import pyarrow.parquet as pq


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def first(path):
    return next(pq.ParquetFile(path).iter_batches(batch_size=1)).to_pylist()[0]


def main(root, out):
    data = root / "obelisk-harbor/stage1-full/prepared"
    result = {}
    m = first(next((root / "MemoryAgentBench/data").glob("Conflict_Resolution*.parquet")))
    ids = m["metadata"]["qa_pair_ids"]
    assert len(ids) == 100 and ids == [f"factconsolidation_mh_6k_no{i}" for i in range(100)]
    result["mab"] = [
        {
            "case": "mab",
            "set": "mh6k",
            "phase": "after",
            "index": i + 1,
            "source_id": ids[n],
            "question": m["questions"][n],
            "gold": m["answers"][n],
        }
        for i, n in enumerate([*range(1, 9), 0, *range(9, 100)])
    ]
    prior = load(Path(__file__).resolve().parents[1] / "mab-retest-0017/results.json")["rows"]
    for q, old in zip(result["mab"][:8], prior, strict=True):
        assert (q["question"], q["gold"]) == (old["question"], old["gold"])
    for phase in ("before", "after"):
        qs = load(data / f"meme-sw_001-{phase}/questions.json")
        assert len(qs) == (6 if phase == "before" else 8)
        result["sw001-" + phase] = [
            {
                "case": "meme",
                "set": "sw001",
                "phase": phase,
                "index": i + 1,
                "source_id": q["question_id"],
                "question": q["question"],
                "gold": q,
            }
            for i, q in enumerate(qs)
        ]
    sample = first(next((root / "BEAM/data").glob("100K-*.parquet")))
    raw = ast.literal_eval(sample["probing_questions"])
    assert str(sample["conversation_id"]) == "1" and len(raw) == 10
    names = [("information_extraction", 0), ("knowledge_update", 0)]
    names += [(k, i) for k in sorted(raw) for i in range(len(raw[k])) if (k, i) not in names]
    assert len(names) == 20
    result["beam001"] = [
        {
            "case": "beam",
            "set": "100k-1",
            "phase": "after",
            "index": i + 1,
            "source_id": f"{k}-{j}",
            "question": raw[k][j]["question"],
            "gold": dict(raw[k][j], category=k),
        }
        for i, (k, j) in enumerate(names)
    ]
    out.mkdir(parents=True, exist_ok=True)
    for name, rows in result.items():
        (out / f"{name}.gold.json").write_text(
            json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        (out / f"{name}.public.json").write_text(
            json.dumps([{k: v for k, v in r.items() if k != "gold"} for r in rows], ensure_ascii=False),
            encoding="utf-8",
        )
        print(name, len(rows))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    main(args.root, args.out)
