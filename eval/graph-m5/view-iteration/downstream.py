"""Measure an additional exact-topic route, leaving the registered M4 control intact."""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from replay import HERE, compact, digest, tokens


def main(runner, out):
    example = runner.parents[1] / "examples/downstream.mjs"
    with tempfile.TemporaryDirectory() as path:
        work = Path(path) / "m4"
        subprocess.run([sys.executable, HERE.parents[1] / "graph-m4/measure.py", work, runner],
                       check=True, stdout=subprocess.DEVNULL)
        reference = json.loads((work / "receipt.json").read_text())
        phase = work / "before"
        shutil.copyfile(work / "held-graph.sqlite", phase / "graph.sqlite")
        files = list(phase.glob("*"))
        before = [digest(f.read_bytes()) for f in files]
        result = json.loads(subprocess.check_output([
            "node", runner, "--snapshot", phase, example, "--",
            "archive format", "replace OR depends OR release", "trace"
        ], cwd=work))
        assert before == [digest(f.read_bytes()) for f in files]
        assert result["mode"] == "graph"
        expected = {r["ref"]: r["raw"] for r in reference["graph"]["context"]}
        actual = {r["ref"]: r["raw"] for r in result["context"]}
        assert actual == expected and len(actual) == 3
        assert {role for r in result["context"] for role in r["roles"]} == {
            "current", "prior", "replaces", "dependent", "depends_on"}
        costs = [(x["tool"], tokens(compact(x["output"]))) for x in result["calls"]]
        measured = sum(n for _, n in costs)
        old = reference["primitive_metrics"]
        control = old["control"]["read_tokens"]
        report = dict(node=reference["node"], encoding=reference["encoding"], phase=reference["phase"],
                      history_sha256=reference["history_sha256"], script_sha256=digest(example.read_bytes()),
                      control=control, registered_graph=old["graph"]["read_tokens"],
                      exact_topic=measured, calls=costs, saving=1 - measured/control,
                      context_tokens=tokens("\n".join(compact(r) for r in result["context"])),
                      same_native_records=True, locators=reference["native_locations"],
                      context=result["context"], provider_calls=0)
        out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(report["node"], report["control"], report["registered_graph"], measured, report["saving"])


if __name__ == "__main__":
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
