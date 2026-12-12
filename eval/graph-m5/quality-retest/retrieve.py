"""Run a frozen comparison without loading answers, grades or gold."""

import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / "quality-acceptance"
sys.path.insert(0, str(BASE))

import prepare
from audit import audit, data

SCRIPT = "ceea617c5bf94956224e177df6f75675e1da418a526c513c5dcd844548cee471"


def run(runner, pairs, original, out):
    meta = out / "private"
    meta.mkdir(parents=True, exist_ok=True)
    for name in ("mab", "beam001", "sw001-before", "sw001-after"):
        public = original / "private" / f"{name}.public.json"
        assert all("gold" not in q for q in data(public))
        shutil.copyfile(public, meta / public.name)
        meme = name.startswith("sw")
        source = (original / "fresh" if meme else pairs) / name
        for arm in "AB":
            tag = "fresh" if meme and arm == "B" else "previous"
            old = data(original / "private" / f"{name}-{tag}-{arm}.manifest.json")
            assert prepare.digest((source / "history.sqlite").read_bytes()) == old["history_sha256"]
            if arm == "B":
                assert prepare.digest((source / "graph.sqlite").read_bytes()) == old["graph_sha256"]
            prepare.main(runner, source, out, name, "retest", arm, candidate_sha256=SCRIPT)
            path = meta / f"{name}-retest-{arm}.manifest.json"
            new = data(path)
            assert new["graph_sha256"] == old["graph_sha256"]
            assert new["history_sha256"] == old["history_sha256"]
            for x, y in zip(old["rows"], new["rows"], strict=True):
                assert all(
                    y[k] == x[k] for k in ("case", "source_id", "phase", "index", "question", "arm")
                )
                assert x["uid"] != y["uid"] and y["context_tokens"] <= 5000 and y["calls"] <= 96
                if arm == "A":
                    assert {k: v for k, v in x.items() if k not in ("tag", "uid")} == {
                        k: v for k, v in y.items() if k not in ("tag", "uid")
                    }
        if meme:
            phase = name.split("-")[-1]
            frozen = audit(runner, original, phase, candidate=path)
            assert frozen == next(r for r in data(BASE / "graph-audit.json") if r["phase"] == phase)
            print("Frozen input matches", phase, frozen["matched_reader_inputs"])
    print("All archive and control checks passed")


if __name__ == "__main__":
    run(*(Path(arg).resolve() for arg in sys.argv[1:]))
