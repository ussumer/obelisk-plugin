"""Check frozen-pair parity, coverage and source offsets separately from scoring."""

import json
import sqlite3
import subprocess
import sys
from pathlib import Path

from prepare import digest, pack


def data(path):
    return json.loads(path.read_text())


def audit(runner, root, phase, *, candidate=None):
    name = "sw001-" + phase
    work = root / "fresh" / name
    snap = root / "fresh/frozen" / name
    run = data(work / "run.json")
    pair = data(snap / "phase.json")
    proof = data(work / "freeze-check.json")
    files = [snap / "history.sqlite", snap / "graph.sqlite", snap / "phase.json"]
    hashes = [digest(f.read_bytes()) for f in files]
    assert hashes[:2] == [pair["history_sha256"], pair["graph_sha256"]]
    manifest = data(candidate or root / "private" / (name + "-fresh-B.manifest.json"))
    for k in ["history_sha256", "graph_sha256"]:
        assert manifest[k] == proof[k]
    db = sqlite3.connect(files[0].as_uri() + "?mode=ro", uri=True)
    graph = sqlite3.connect(files[1].as_uri() + "?mode=ro", uri=True)
    history = {}
    for ref, raw, sha in db.execute("select stable_ref,raw,sha256 from records"):
        assert digest(raw) == sha
        history[ref] = json.loads(raw)
    assert db.execute("select max(seq) from ingest_changes").fetchone()[0] == pair["H"]
    db.close()
    assert graph.execute("select H,validator from extraction_state").fetchone() == (pair["H"], 12)
    assert graph.execute("select H from crystal_watermark").fetchone()[0] == pair["H"]
    issued = []
    offered = set()
    for packet, raw, error in graph.execute(
        "select input,raw_output,error from extraction_attempt order by id"
    ):
        assert error is None
        issued.append((digest(packet.encode()), digest(raw.encode())))
        offered.update(r["ref"] for r in json.loads(packet)["evidence"])
    assert issued == [(p["input"], p["output"]) for p in run["packets"]]
    assert offered == {ref for ref, r in history.items() if r["type"] == "model_msg"}
    n = 0
    for ref, path, start, quote in graph.execute(
        "select stable_ref,path,start,excerpt from support union all select stable_ref,path,start,literal from mention"
    ):
        field = history[ref]
        for part in json.loads(path):
            field = field[part]
        b = quote.encode("utf-16-le")
        assert field.encode("utf-16-le")[2 * start : 2 * start + len(b)] == b
        n += 1
    counts = {
        t: graph.execute("select count(*) from " + t).fetchone()[0]
        for t in [
            "evidence",
            "claim_version",
            "entity",
            "mention",
            "graph_relation",
            "crystal_basis",
            "crystal_version",
        ]
    }
    kinds = dict(graph.execute("select type,count(*) from graph_relation group by type"))
    graph.close()
    for row in manifest["rows"]:
        result = json.loads(
            subprocess.check_output(
                [
                    "node",
                    runner,
                    "--snapshot",
                    snap,
                    runner.parents[1] / "examples/research.mjs",
                    "--",
                    row["question"],
                ]
            )
        )
        text, items = pack(result["evidence"], False)
        assert (
            result["phase"] == pair["phase"] == name and digest(text.encode()) == row["context_sha256"]
        )
        assert [r["ref"] for r in items] == row["refs"]
        assert all(r["ref"] in history for r in result["evidence"])
    assert hashes == [digest(f.read_bytes()) for f in files]
    return {
        "phase": phase,
        "hashes": proof,
        "model": run["model"],
        "annotations": run["annotations_sha256"],
        "recipe": run["recipe"],
        "H": pair["H"],
        "packets": len(issued),
        "messages": len(offered),
        "units": run["packets"][-1]["last"],
        "verified_spans": n,
        "counts": counts,
        "edges": kinds,
        "unavailable": len(run["unavailable"]),
        "unchanged": True,
        "matched_reader_inputs": len(manifest["rows"]),
    }


if __name__ == "__main__":
    runner, root, out = [Path(p).resolve() for p in sys.argv[1:]]
    result = [audit(runner, root, phase) for phase in ("before", "after")]
    out.write_text(json.dumps(result, indent=2) + "\n")
    print([(r["phase"], r["verified_spans"], r["matched_reader_inputs"]) for r in result])
