from common import *
work=Path(sys.argv[1]).resolve()
for n in range(1,9):
    for arm in "AB":
        label=f"{n:02d}-{arm}"
        trial=work/"trials"/(label+".json")
        if json.loads(trial.read_text())["error"]:
            save(work/"trials"/(label+".prediction.json"),dict(prediction="",failure="retrieval failed",elapsed_ms=0))
            continue
        res=run(["node","--import",HERE/"wire.mjs",HERE/"reader.mjs",work,label],work,
                {"PILOT_ALLOWED":str(work/"trials"/(label+".body.json")),"PILOT_KIND":label,"PILOT_AUDIT_DIR":str(work/"audit"),
                 "OBELISK_EXTRACT_KEY_FILE":os.environ["PILOT_KEY_FILE"]})
        if res["code"]:
            save(work/"trials"/(label+".prediction.json"),dict(prediction="",failure=res["stderr"],elapsed_ms=round(res["elapsed_s"]*1000)))
        print(label,flush=True)
