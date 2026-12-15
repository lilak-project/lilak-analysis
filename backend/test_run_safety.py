"""The Home run menu and the Files mounts stay inside what they may do (2026-12-16 review, A1–A4).
Run: cd analysis/backend && ../../service_manager/.venv/bin/python test_run_safety.py"""
import os
import sys
import tempfile
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))
import files  # noqa: E402
import run  # noqa: E402

os.environ.update({"PORTAL_SERVICE_KEY": "svc-secret", "MY_API_TOKEN": "tok", "PLAIN_SETTING": "kept"})
TMP = Path(tempfile.mkdtemp(prefix="run-safety-"))


def identity(request: Request) -> dict:
    who = request.headers.get("x-who", "")
    return {"authenticated": bool(who), "email": f"{who}@x.org", "role": "manager" if who == "boss" else "user"}


app = FastAPI()
app.include_router(run.build_run_router(lilak_path=TMP / "lilak", identity=identity, data_root=TMP, service="analysis"))
app.include_router(files.build_files_router(identity=identity, data_root=TMP, service="analysis"))
c = TestClient(app)
boss, user = {"x-who": "boss"}, {"x-who": "ann"}

seen = []


class FakeProc:
    pid, stdout = 1, iter(())
    def poll(self): return 0
    def wait(self): return 0


run.subprocess.Popen = lambda args, **kw: (seen.append((args, kw)), FakeProc())[1]
home = TMP / "analysis" / "user" / files.user_key_of("boss@x.org")


def put(rel: str) -> str:
    p = home / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("x\n")
    return f"home/{rel}"


# A2: only a manager starts a run (MANAGERS_ONLY), and only when signed in.
assert c.post("/api/run/start", json={"path": "home/x.mac"}, headers=user).status_code == 403
assert c.post("/api/run/start", json={"path": "home/x.mac"}).status_code == 401

# A1: a name that would run as shell or C++ is refused before anything starts …
for bad in ["a$(touch PWNED).mac", 'q"b.mac', "back\\slash.mac", "tick`id`.mac", "d$(id)/ok.mac"]:
    r = c.post("/api/run/start", json={"path": put(bad)}, headers=boss)
    assert r.status_code == 400, (bad, r.status_code)
assert seen == []
# … a folder ROOT would read its startup files from too (-n does not stop a local .rootrc) …
put("rc/.rootrc")
assert c.post("/api/run/start", json={"path": put("rc/ok.mac")}, headers=boss).status_code == 400
assert seen == []

# … and a plain name runs with the names only in the environment, never in the shell's text.
r = c.post("/api/run/start", json={"path": put("mydir/run 한글_1.mac")}, headers=boss)
assert r.status_code == 200, r.text
for _ in range(50):
    if seen:
        break
    time.sleep(0.05)
(args, kw), = seen
inner, env = args[-1], kw["env"]
assert "run 한글_1" not in inner and "mydir" not in inner, inner
assert '"$LKANA_MACRO' in inner and 'cd "$LKANA_RUNDIR"' in inner and "root -l -b -q -n " in inner
assert env["LKANA_MACRO"].endswith("mydir/run 한글_1.mac") and env["LKANA_RUNDIR"].endswith("/mydir")

# A3: the portal's key and anything named like a secret never reach the run.
assert "PORTAL_SERVICE_KEY" not in env and "MY_API_TOKEN" not in env and env.get("PLAIN_SETTING") == "kept"

# A4: a system mount is only saved for a host path the portal approved.
asked = []


def reach(path, why=""):
    asked.append(path)
    if path != "/approved":
        raise HTTPException(403, "not approved")


files.require_reach = reach
r = c.put("/api/files/admin/mounts", json={"mounts": [{"name": "etc", "path": "/etc"}]}, headers=boss)
assert r.status_code == 403 and asked == ["/etc"], (r.status_code, asked)
r = c.put("/api/files/admin/mounts", json={"mounts": [{"name": "ok", "path": "/approved"}]}, headers=boss)
assert r.status_code == 200 and r.json()["mounts"][0]["path"] == "/approved"
assert c.put("/api/files/admin/mounts", json={"mounts": []}, headers=user).status_code == 403

print("run safety ok")
