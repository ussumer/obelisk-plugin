"""Use the registered 0016 benchmark driver with the accepted 0017 host configuration."""
from pathlib import Path
import runpy
import sys

pilot = Path(__file__).resolve().parent.parent / "mab-pilot"
sys.path.insert(0, str(pilot))
import common

original = common.run
def run(args, work, extra=None):
    if extra and extra.get("PILOT_KIND") == "build":
        extra = dict(extra, OBELISK_EXTRACT_BASE_URL="https://api.fathompeak.cn/v1",
                     OBELISK_EXTRACT_MODEL="deepseek-v4.1-flash", OBELISK_EXTRACT_MAX_TOKENS="16384")
    return original(args, work, extra)
common.run = run
runpy.run_path(str(pilot / "build.py"), run_name="__main__")
