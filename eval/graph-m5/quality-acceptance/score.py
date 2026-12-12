"""Offline paired scoring. Run with `python score.py records.json` or call score(records).

References: stage1-full/upstream/evaluation/src/evaluators/{memoryagentbench,meme_judge}.py
and obelisk-compact-f0e1e36/{score,summary,report}.py. No model calls or judge imports.
"""

import json
import math
import re
import string
import sys
from collections import defaultdict
from pathlib import Path

TASKS = ("ER", "Agg", "Tr", "Del", "Cas", "Abs")
GATED = {"Cas", "Abs", "Del"}


def _normalize_answer(text):
    text = "".join(ch for ch in text.lower() if ch not in string.punctuation)
    return " ".join(re.sub(r"\b(a|an|the)\b", " ", text).split())


def _grade(row, before):
    case, answer, gold = row["case"], row["answer"], row["gold"]
    judge = row.get("judge")
    if not isinstance(answer, str):
        raise TypeError("Expected an answer string")
    if case == "mab":
        if not isinstance(gold, list) or not gold or not all(isinstance(g, str) for g in gold):
            raise ValueError("Expected MAB gold strings")
        prediction = _normalize_answer(answer)
        raw = int(any(_normalize_answer(g) in prediction for g in gold if g))
        return {"raw": raw, "score": raw, "pass_type": "raw"}

    if not isinstance(gold, dict) or gold.get("question") != row["question"]:
        raise ValueError("Question differs from the gold record")
    if case == "beam":
        rubric = gold["rubric"]
        if (
            not isinstance(rubric, list)
            or not rubric
            or not isinstance(judge, list)
            or len(judge) != len(rubric)
            or any(type(v) not in (int, float) or v not in (0, 0.5, 1) for v in judge)
        ):
            raise ValueError("Expected one numeric grade (0, 0.5 or 1) per BEAM nugget")
        raw = sum(judge) / len(rubric)
        return {"raw": raw, "score": raw, "pass_type": "raw", "nuggets": judge}

    task = gold["task_type"].split(" (")[0]
    if task not in TASKS or gold["phase"] != row["phase"] or not gold["entity_key"]:
        raise ValueError("Invalid MEME task, phase or entity")
    if task == "ER":
        reference = next(iter(gold["entity_values"].values()), gold["answer"])
        judge = " ".join(str(reference).lower().split()) in " ".join(answer.lower().split())
    if type(judge) is not bool:
        raise ValueError("Expected a boolean MEME judgment")
    raw = int(judge)
    result = {"raw": raw, "score": raw, "pass_type": "raw"}
    key = (row["set"], gold["episode_id"], row["arm"], gold["entity_key"])
    if row["phase"] == "before":
        if key in before:
            raise ValueError(f"Ambiguous MEME prerequisite {key}")
        before[key] = (row["index"], judge)
    elif task in GATED:
        index, passed = before.get(key, (None, False))
        if passed:
            kind = "real" if judge else "knew_but_failed"
        else:
            kind = "trivial" if judge else "never_knew"
        result.update(before_index=index, before_pass=passed, pass_type=kind, score=raw * passed)
    return result


def _winner(a, b):
    return "A" if a > b else "B" if b > a else "tie"


def _summary(pairs):
    n = len(pairs)
    out = {"n": n}
    for arm in "AB":
        points = math.fsum(p[arm]["score"] for p in pairs)
        raw = math.fsum(p[arm]["raw"] for p in pairs)
        out[arm] = {"points": points, "accuracy": points / n, "raw_points": raw, "raw_accuracy": raw / n}
        if pairs[0]["case"] == "beam":
            grades = [v for p in pairs for v in p[arm]["nuggets"]]
            out[arm].update(
                nugget_count=len(grades),
                nugget_points=sum(grades),
                nugget_accuracy=sum(grades) / len(grades),
            )
    for prefix in ("", "raw_"):
        for result, label in (("B", "up"), ("A", "down"), ("tie", "tied")):
            out[prefix + label] = sum(p[prefix + "winner"] == result for p in pairs)
    out["delta"] = out["B"]["accuracy"] - out["A"]["accuracy"]
    return out


def _meme_summary(after):
    """Pool questions within tasks, including a zero for each absent task."""
    out = {}
    for arm in "AB":
        by_task = {t: [p[arm]["score"] for p in after if p["task"] == t] for t in TASKS}
        scores = {t: sum(v) / len(v) if v else 0.0 for t, v in by_task.items()}
        out[arm] = {
            "by_task": by_task,
            "task_scores": scores,
            "macro": sum(scores.values()) / len(TASKS),
        }
    out["delta"] = out["B"]["macro"] - out["A"]["macro"]
    return out


def score(records):
    """Score one pair per (case, set, phase, index), in arbitrary input order.

    'up' counts B wins, 'down' counts A wins. 'pilot' and 'source_id' are
    optional metadata shared by the two arms. Keep each episode in its own set.
    """
    paired = defaultdict(dict)
    for row in records:
        key = (row["case"], row["set"], row["phase"], row["index"])
        arm = row["arm"]
        if (
            row["case"] not in ("mab", "meme", "beam")
            or arm not in ("A", "B")
            or row["phase"] not in ("before", "after")
            or not row["set"]
            or type(row["index"]) is not int
            or row["index"] < 1
            or type(row.get("pilot", False)) is not bool
        ):
            raise ValueError(f"Invalid row identity {key} {arm}")
        if arm in paired[key]:
            raise ValueError(f"Duplicate answer {key} {arm}")
        paired[key][arm] = row
    if not paired:
        raise ValueError("Empty evaluation")

    before, groups, pairs = {}, defaultdict(list), []
    # The prerequisite must be available even when records were shuffled for judging.
    for key in sorted(paired, key=lambda k: (k[0], k[1], k[2] == "after", k[3])):
        arms = paired[key]
        if set(arms) != {"A", "B"}:
            raise ValueError(f"Unpaired answer {key}")
        a, b = arms["A"], arms["B"]
        if any(a.get(f) != b.get(f) for f in ("question", "gold", "source_id", "pilot")):
            raise ValueError(f"Mismatched pair {key}")
        case, name, phase, index = key
        pair = {
            "case": case,
            "set": name,
            "phase": phase,
            "index": index,
            "question": a["question"],
            "source_id": a.get("source_id"),
            "pilot": a.get("pilot", False),
        }
        if case == "meme":
            pair.update(task=a["gold"]["task_type"].split(" (")[0], entity=a["gold"]["entity_key"])
        elif case == "beam":
            pair["category"] = a["gold"]["category"]
        for arm in "AB":
            try:
                pair[arm] = _grade(arms[arm], before)
            except (KeyError, TypeError, ValueError) as err:
                raise ValueError(f"{key} {arm}: {err}") from err
        pair["raw_winner"] = _winner(pair["A"]["raw"], pair["B"]["raw"])
        pair["winner"] = _winner(pair["A"]["score"], pair["B"]["score"])
        groups[(case, name, phase)].append(pair)
        pairs.append(pair)

    summaries, meme, pooled = [], {}, []
    for (case, name, phase), subset in groups.items():
        group = dict(case=case, set=name, phase=phase, **_summary(subset))
        pilot = [p for p in subset if p["pilot"]]
        if pilot and case != "meme":
            group["pilot"] = _summary(pilot)
        if case == "beam":
            group["by_category"] = {
                c: _summary([p for p in subset if p["category"] == c])
                for c in sorted({p["category"] for p in subset})
            }
        if case == "meme" and phase == "after":
            meme[name] = _meme_summary(subset)
            pooled.extend(subset)
        summaries.append(group)
    result = {"groups": summaries, "meme": meme, "pairs": pairs}
    if len(meme) > 1:
        result["meme_pooled"] = _meme_summary(pooled)
    return result


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python score.py records.json")
    data = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8-sig"))
    print(json.dumps(score(data), indent=2))
