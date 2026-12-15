"""run.py — execute LILAK macros and stream logs (the Home 'run' menu).

Drop-in router, like configure.py / files.py:

    from run import build_run_router
    app.include_router(build_run_router(lilak_path=..., identity=identity))

Step 2 of LILAK_SERVICE_PLAN.md. A LILAK reco/analysis macro is executed exactly
the way `lilak run <macro>` does — `root -l -b -q run_lilak.C("<macro>")` — inside
a LOGIN shell so the user's ROOT + LILAK environment (thisroot / command_lilak.sh)
is available. The macro runs in ITS OWN directory so its relative include / input /
OutputPath entries resolve against the user's workspace, and any `.root` produced
there is offered back for download.

Jobs are tracked in memory (state machine + a growing log buffer the frontend
polls). RUNNER selects the backend:
  local  → run the subprocess here (default)
  sci    → delegate to a sci-runner (SCI_RUNNER_URL) — structured but not wired yet.
"""
import os
import re
import shlex
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Callable, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from files import user_key_of   # same per-user workspace id derivation

RUNNER = os.environ.get("ANALYSIS_RUNNER") or ("sci" if os.environ.get("SCI_RUNNER_URL") else "local")
JOB_TIMEOUT_SEC = int(os.environ.get("ANALYSIS_JOB_TIMEOUT_SEC", "1800"))  # 30 min wall clock
MAX_LOG_LINES = 5000
KEEP_JOBS = 30   # most-recent jobs kept per user
# Who may start a run: a run is ROOT/C++ on this machine as the service's account, so managers only
# until the user decides otherwise (2026-12-16). False lets every signed-in account run its own macros.
MANAGERS_ONLY = True
# A path becomes a C++ string literal (run_lilak.C("…")): a quote, a backslash or a control character
# would end it and let the rest of the name run as C++; ROOT also expands `$` in file names (some
# versions through a shell). A macro or folder whose path holds any of these is not run.
UNSAFE_PATH = re.compile(r'["\\$`\x00-\x1f\x7f]')
# Read by ROOT from the folder it starts in: -n skips logon/logoff, but a local .rootrc is read anyway
# (plugin handlers, macro paths), so a run folder holding any of these is not run.
ROOT_STARTUP = (".rootrc", "rootlogon.C", "rootlogoff.C", "rootalias.C")
# The portal's settings and anything named like a secret never reach a run (as lilak_flow's run_env).
SECRET_RX = re.compile(r"^PORTAL_|KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL", re.IGNORECASE)


def run_env(env=None) -> dict:
    """This process's environment without the secrets (SECRET_RX)."""
    return {k: v for k, v in (os.environ if env is None else env).items() if not SECRET_RX.search(k)}


def build_run_router(*, lilak_path, identity: Callable, data_root=None, service=None) -> APIRouter:
    LILAK_PATH = Path(lilak_path).expanduser().resolve()
    _service = service or os.environ.get("PORTAL_SERVICE", "analysis")
    _default_root = Path(__file__).resolve().parents[2] / "data"
    DATA_ROOT = Path(data_root or os.environ.get("PORTAL_DATA_ROOT", _default_root)) / _service
    USERS_ROOT = DATA_ROOT / "user"
    SHARED_ROOT = DATA_ROOT / "shared"

    # NPTool env: libLILAK.dylib links libNPCore.dylib, and the user sources
    # nptool.sh from .zshrc — but `zsh -lc` (non-interactive login) does NOT read
    # .zshrc, so we discover and source it (+ set NPLib_DIR / DYLD) ourselves.
    _npenv: dict = {}

    def _nptool_env() -> dict:
        if _npenv:
            return _npenv
        hit = None
        for base in (os.environ.get("NPTOOL_ROOT"), str(Path.home() / "Research")):
            if not base:
                continue
            try:
                hit = next(Path(base).rglob("libNPCore.dylib"), None) or next(Path(base).rglob("libNPCore.so"), None)
            except OSError:
                hit = None
            if hit:
                break
        if hit:
            lib_dir = hit.parent                 # …/NPLib/lib
            nplib_dir = lib_dir.parent           # …/NPLib
            nptool_root = nplib_dir.parent       # …/nptool_cens
            sh = nptool_root / "nptool.sh"
            _npenv.update(nplib_dir=str(nplib_dir), lib_dir=str(lib_dir),
                          nptool_sh=str(sh) if sh.is_file() else "")
        return _npenv

    def _user(u: dict) -> dict:
        if not u.get("authenticated") or not u.get("email"):
            raise HTTPException(status_code=401, detail="로그인이 필요합니다.")
        return {"key": user_key_of(u["email"]), "manager": (u.get("role") or "") == "manager",
                "name": u.get("name") or u.get("username") or ""}

    def _base_for(user: dict, root: str, first: str):
        if root == "home":
            return USERS_ROOT / user["key"], "home", USERS_ROOT / user["key"]
        if root == "shared":
            return SHARED_ROOT, "shared", SHARED_ROOT
        if root == "users":
            if not user["manager"]:
                raise HTTPException(status_code=403, detail="관리자만 접근할 수 있습니다.")
            if not first or first in (".", "..") or "\\" in first:
                raise HTTPException(status_code=400, detail="사용자를 지정하세요.")
            return USERS_ROOT / first, f"users/{first}", USERS_ROOT / first
        raise HTTPException(status_code=404, detail="알 수 없는 경로입니다.")

    def resolve_macro(user: dict, vpath: str):
        """Virtual macro path → (abs Path, workspace root abs, workspace virtual prefix)."""
        parts = [s for s in (vpath or "").strip().strip("/").split("/") if s]
        if not parts:
            raise HTTPException(status_code=400, detail="매크로 경로가 필요합니다.")
        root, rest = parts[0], parts[1:]
        first = rest[0] if (root == "users" and rest) else ""
        base, vprefix, ws_root = _base_for(user, root, first)
        if root == "users":
            rest = rest[1:]
        rbase = ws_root.resolve()
        p = (rbase / "/".join(rest)).resolve() if rest else rbase
        if p != rbase and rbase not in p.parents:
            raise HTTPException(status_code=403, detail="잘못된 경로입니다.")
        if not p.is_file():
            raise HTTPException(status_code=404, detail="파일을 찾을 수 없습니다.")
        return p, rbase, vprefix

    # ── in-memory job store ────────────────────────────────────────────────────
    _jobs: dict = {}          # job_id → job dict
    _logs: dict = {}          # job_id → list[str]
    _cancel: set = set()      # job_ids asked to stop
    _lock = threading.Lock()

    def _log(jid: str, line: str) -> None:
        with _lock:
            buf = _logs.setdefault(jid, [])
            buf.append(line)
            if len(buf) > MAX_LOG_LINES:
                del buf[: len(buf) - MAX_LOG_LINES]

    def _set(jid: str, **kw) -> None:
        with _lock:
            _jobs[jid].update(kw)

    def _collect_outputs(ws_root: Path, vprefix: str, since: float) -> list[dict]:
        """.root files under the workspace modified after the run started."""
        out = []
        try:
            for p in ws_root.rglob("*.root"):
                try:
                    st = p.stat()
                except OSError:
                    continue
                if st.st_mtime + 0.5 >= since:
                    rel = p.relative_to(ws_root).as_posix()
                    out.append({"name": p.name, "path": f"{vprefix}/{rel}", "size": st.st_size})
        except OSError:
            pass
        out.sort(key=lambda x: x["name"])
        return out

    # LILAK reports init problems but still exits root with rc=0 — catch these so a
    # broken run isn't shown as "done".
    _INIT_FAIL = ("Initialize failed", "Initialization failed", "Error while initializing")

    def _redactor(ws_root: Path):
        """Show paths as the ENV VARS the run actually exports, instead of raw
        absolute paths (workspace → $LKANA_WORKSPACE, LILAK → $LILAK_PATH, home → ~)."""
        subs = [(str(ws_root), "$LKANA_WORKSPACE"),
                (str(DATA_ROOT), "$DATA_ROOT"),
                (str(LILAK_PATH), "$LILAK_PATH"),
                (str(Path.home()), "~")]
        subs.sort(key=lambda s: len(s[0]), reverse=True)   # longest paths first

        def red(line: str) -> str:
            for needle, repl in subs:
                if needle:
                    line = line.replace(needle, repl)
            return line
        return red

    def _ensure_output_dirs(macro_abs: Path, run_dir: str) -> None:
        """LKRun opens the output file but doesn't create its directory — pre-make
        any OutputPath dir declared in the macro so TFile can be created."""
        try:
            for raw in macro_abs.read_text(encoding="utf-8", errors="replace").splitlines():
                s = raw.strip()
                if not s or s.startswith("#"):
                    continue
                parts = s.split()
                if len(parts) >= 2 and parts[0].split("/")[-1] == "OutputPath":
                    d = Path(parts[1])
                    if not d.is_absolute():
                        d = Path(run_dir) / d
                    d.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass

    def _run_local(jid: str, macro_abs: Path, ws_root: Path, vprefix: str) -> None:
        started = time.time()
        red = _redactor(ws_root)
        _ensure_output_dirs(macro_abs, str(macro_abs.parent))
        rel_macro = macro_abs.relative_to(ws_root).as_posix()   # e.g. macros/run_npflat_reco.mac
        rel_dir = str(Path(rel_macro).parent)                   # e.g. macros
        # The user's names (folder, macro) never enter the shell text: they ride in the environment
        # ($LKANA_RUNDIR, $LKANA_MACRO) and are only expanded inside double quotes, so a `$(…)`,
        # `;` or backtick in a name stays a name. ($LKANA_WORKSPACE too; $LILAK_PATH is set by lilak.sh.)
        child_env = {**run_env(), "LKANA_WORKSPACE": str(ws_root), "LKANA_RUNDIR": str(macro_abs.parent),
                     "LKANA_MACRO": str(macro_abs)}
        env = _nptool_env()
        pre = []
        if env.get("nptool_sh"):
            pre.append(f'source {shlex.quote(env["nptool_sh"])} >/dev/null 2>&1')
        if env.get("nplib_dir"):
            pre.append(f'export NPLib_DIR={shlex.quote(env["nplib_dir"])}')
        if env.get("lib_dir"):
            pre.append(f'export DYLD_LIBRARY_PATH={shlex.quote(env["lib_dir"])}:$DYLD_LIBRARY_PATH')
            pre.append(f'export LD_LIBRARY_PATH={shlex.quote(env["lib_dir"])}:$LD_LIBRARY_PATH')
        pre.append(f'source {shlex.quote(str(LILAK_PATH))}/lilak.sh >/dev/null 2>&1')
        # -n: no logon from the run folder or ~/.rootrc; LILAK's own rootlogon.C (what ~/.rootrc's
        # Rint.Logon names) is run by its path instead, to load the libraries.
        exec_line = ('exec root -l -b -q -n "$LILAK_PATH/macros/rootlogon.C" '
                     '"$LILAK_PATH/macros/run_lilak.C(\\"$LKANA_MACRO\\")"')
        inner = '; '.join(pre) + '; cd "$LKANA_RUNDIR" || exit 1; ' + exec_line
        _log(jid, f'$ cd $LKANA_WORKSPACE/{rel_dir}; root -l -b -q run_lilak.C("$LKANA_WORKSPACE/{rel_macro}")')
        try:
            proc = subprocess.Popen(["/bin/zsh", "-lc", inner], stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, bufsize=1,
                                    start_new_session=True, env=child_env)
        except Exception as e:  # noqa: BLE001
            _log(jid, f"실행 시작 실패: {e}")
            _set(jid, state="failed", ended=time.time())
            return
        _set(jid, state="running", pid=proc.pid)

        def _watchdog():
            for _ in range(int(JOB_TIMEOUT_SEC)):
                time.sleep(1)
                if proc.poll() is not None:
                    return
                if jid in _cancel:
                    break
            if proc.poll() is None:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                except OSError:
                    pass
        threading.Thread(target=_watchdog, daemon=True).start()

        init_failed = False
        for line in proc.stdout:
            ln = red(line.rstrip("\n"))
            if any(m in ln for m in _INIT_FAIL):
                init_failed = True
            _log(jid, ln)
        rc = proc.wait()
        cancelled = jid in _cancel
        state = "stopped" if cancelled else ("failed" if (rc != 0 or init_failed) else "done")
        outs = _collect_outputs(ws_root, vprefix, started)
        if cancelled:
            _log(jid, "— 중단됨")
        elif init_failed:
            _log(jid, f"— LILAK 초기화 실패 (rc={rc}) · 출력 {len(outs)}개 · 입력/설정 파일을 확인하세요")
        else:
            _log(jid, f"— 종료 (rc={rc}) · 출력 {len(outs)}개")
        _set(jid, state=state, rc=rc, ended=time.time(), outputs=outs)
        _cancel.discard(jid)

    def _run_sci(jid: str, macro_abs: Path, ws_root: Path, vprefix: str) -> None:
        _log(jid, "sci-runner 위임(RUNNER=sci)은 아직 준비 중입니다. RUNNER=local 로 실행하세요.")
        _set(jid, state="failed", rc=None, ended=time.time())

    def _spawn(user: dict, vpath: str) -> dict:
        macro_abs, ws_root, vprefix = resolve_macro(user, vpath)
        if UNSAFE_PATH.search(str(macro_abs)):
            raise HTTPException(status_code=400, detail="이름에 따옴표·역슬래시·$·`·제어 문자가 있는 매크로나 폴더는 실행하지 않습니다.")
        if any((macro_abs.parent / n).exists() for n in ROOT_STARTUP):
            raise HTTPException(status_code=400, detail=f"실행 폴더에 ROOT 시작 파일({', '.join(ROOT_STARTUP)})이 있으면 실행하지 않습니다.")
        jid = uuid.uuid4().hex[:12]
        job = {"id": jid, "user_key": user["key"], "path": vpath, "name": macro_abs.name,
               "state": "starting", "rc": None, "started": time.time(), "ended": None,
               "pid": None, "runner": RUNNER, "outputs": []}
        with _lock:
            _jobs[jid] = job
            _logs[jid] = []
            # prune old finished jobs for this user
            mine = [j for j in _jobs.values() if j["user_key"] == user["key"]]
            for old in sorted(mine, key=lambda j: j["started"])[:-KEEP_JOBS]:
                _jobs.pop(old["id"], None)
                _logs.pop(old["id"], None)
        target = _run_sci if RUNNER == "sci" else _run_local
        threading.Thread(target=target, args=(jid, macro_abs, ws_root, vprefix),
                         name=f"run-{jid}", daemon=True).start()
        return job

    def _job_or_404(jid: str, user: dict) -> dict:
        j = _jobs.get(jid)
        if not j or j["user_key"] != user["key"]:
            raise HTTPException(status_code=404, detail="실행 작업을 찾을 수 없습니다.")
        return j

    # ── routes ─────────────────────────────────────────────────────────────────
    router = APIRouter(prefix="/api/run", tags=["run"], dependencies=[Depends(identity)])

    class StartBody(BaseModel):
        path: str

    @router.post("/start")
    def start(body: StartBody, u: dict = Depends(identity)) -> dict:
        if not (body.path or "").strip():
            raise HTTPException(status_code=400, detail="실행할 매크로를 선택하세요.")
        user = _user(u)
        if MANAGERS_ONLY and not user["manager"]:
            raise HTTPException(status_code=403, detail="지금은 매니저만 실행할 수 있습니다.")
        return _spawn(user, body.path)

    @router.get("/status")
    def status(id: str, since: int = 0, u: dict = Depends(identity)) -> dict:
        user = _user(u)
        j = _job_or_404(id, user)
        with _lock:
            lines = _logs.get(id, [])
            chunk = lines[since:]
            nxt = len(lines)
        return {**j, "lines": chunk, "next": nxt}

    @router.get("/list")
    def list_jobs(u: dict = Depends(identity)) -> dict:
        user = _user(u)
        mine = [j for j in _jobs.values() if j["user_key"] == user["key"]]
        mine.sort(key=lambda j: j["started"], reverse=True)
        return {"jobs": mine, "runner": RUNNER}

    class StopBody(BaseModel):
        id: str

    @router.post("/stop")
    def stop(body: StopBody, u: dict = Depends(identity)) -> dict:
        user = _user(u)
        j = _job_or_404(body.id, user)
        _cancel.add(body.id)
        pid = j.get("pid")
        if pid and j["state"] == "running":
            try:
                os.killpg(os.getpgid(pid), signal.SIGTERM)
            except OSError:
                pass
        return {"ok": True}

    return router
