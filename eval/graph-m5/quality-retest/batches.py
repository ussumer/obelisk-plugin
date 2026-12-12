"""Issue the repeat in a separate directory. Reuse baseline instructions and batch sizes."""

import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quality-acceptance"))
from jobs import make, read, retest, root
from judge_jobs import answers, judge

CASES = ("mab", "sw001-before", "sw001-after", "beam001")


def readers():
    for n, (name, prefix, size) in enumerate(zip(CASES, "mstb", [10, 1, 1, 2], strict=True), 1):
        make(name, "retest", "r2" + prefix, n, "AB", size, root=retest)
    jobs = [read(f) for f in (retest / "jobs").glob("r2*.json")]
    assert len(jobs) == 68 and sum(len(j["records"]) for j in jobs) == 268
    for j in jobs:
        assert len({r["question"] for r in j["records"]}) == len(j["records"])
        assert all(set(r) == {"id", "instruction", "question", "evidence"} for r in j["records"])


def judges():
    assert len(answers(root=retest)) == 268
    tags = [("retest", "A"), ("retest", "B")]
    for name, prefix in zip(CASES, "mstb", strict=True):
        gold = root / "private" / f"{name}.gold.json"
        shutil.copyfile(gold, retest / "private" / gold.name)
        if name != "mab":
            judge(name, tags, "r2" + prefix, root=retest)
    jobs = [read(f) for f in (retest / "jobs").glob("jr2*.json")]
    assert len(jobs) == 8 and sum(len(j["records"]) for j in jobs) == 64
    for j in jobs:
        assert len({r["question"] for r in j["records"]}) == len(j["records"])
        assert not any("arm" in r or "evidence" in r for r in j["records"])


if __name__ == "__main__":
    {"readers": readers, "judges": judges}[sys.argv[1]]()
