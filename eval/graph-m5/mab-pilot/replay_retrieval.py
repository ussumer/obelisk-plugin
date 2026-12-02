from common import *
from collect import collect
import shutil
import tempfile

def main(original,runner):
    with tempfile.TemporaryDirectory(prefix="mab-readback-") as tmp:
        work=Path(tmp)
        for sub in ["workspace","home","CODEX","CLAUDE","DSH","PENGUIN"]:
            (work/sub).mkdir()
        for file in ["mapping.json","build.json"]:
            shutil.copyfile(original/file,work/file)
        shutil.copytree(original/"frozen",work/"frozen")
        collect(work,runner)
        for n in range(1,9):
            for arm in "AB":
                for suffix in [".json",".body.json"]:
                    name=f"{n:02d}-{arm}"+suffix
                    one=json.loads((original/"trials"/name).read_text())
                    two=json.loads((work/"trials"/name).read_text())
                    one.pop("retrieval_s",None);two.pop("retrieval_s",None)
                    assert one==two,name
    print("Verified all 16 installed retrieval traces and reader inputs; zero provider calls.")
if __name__=="__main__":main(*(Path(s).resolve() for s in sys.argv[1:]))
