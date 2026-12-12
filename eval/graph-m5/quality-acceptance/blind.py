"""Single-use local interface for a model working on an anonymized reading or judging job."""

import json
import sys

from jobs import retest
from jobs import root as baseline

sys.stdout.reconfigure(encoding="utf-8")
name = sys.argv[1]
assert name.isalnum()
root = retest if name.startswith(("r2", "jr2")) else baseline
job = json.loads((root / "jobs" / f"{name}.json").read_text(encoding="utf-8"))
dest = root / "answers" / f"{name}.json"
if len(sys.argv) == 2:
    print(job["instructions"])
    for idx, row in enumerate(job["records"], 1):
        print("-------", idx, "-------")
        for field, text in row.items():
            if field not in ("id", "instruction"):
                print(
                    field.upper(),
                    text if isinstance(text, str) else json.dumps(text, ensure_ascii=False),
                )
else:
    assert sys.argv[2] == "save"
    answer = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
    assert len(answer) == len(job["records"])
    result = {}
    for row, pair in zip(job["records"], answer, strict=True):
        assert isinstance(pair, list) and len(pair) == 2
        value, support = pair
        if job["role"] == "judge":
            assert isinstance(support, str) and support.strip()
            if "rubric" in row:
                assert len(value) == len(row["rubric"]) and all(
                    isinstance(v, (int, float)) and v in (0, 0.5, 1) for v in value
                )
            else:
                assert isinstance(value, bool)
        else:
            assert isinstance(value, str) and value.strip() and isinstance(support, list)
            for quote in support:
                if isinstance(quote, int):
                    assert any(line.startswith(f"{quote}. ") for line in row["evidence"].splitlines()), (
                        row["question"],
                        quote,
                    )
                else:
                    assert isinstance(quote, str) and quote and quote in row["evidence"], (
                        row["question"],
                        quote,
                    )
        result[row["id"]] = pair
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open("x", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=1)
    print("Saved", len(result))
