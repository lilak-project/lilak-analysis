"""configure.py — LILAK configure flow graph as a drop-in router (Home 탭).

The web port of `lilak configure`. Instead of reimplementing the flow analysis,
this REUSES the graph builder that ships with LILAK itself —
`$LILAK_PATH/macros/lilak_configure_flow_editor.py :: build_graph_model` — which
is pure stdlib and runs headless (verified). The old tool's hand-rolled DOM/SVG
front end is replaced by the analysis frontend (React Flow); this router only
serves the graph model.

    from configure import build_configure_router
    app.include_router(build_configure_router(lilak_path=..., identity=identity))
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Callable, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from files import user_key_of   # reuse the same per-user workspace id derivation


def _ensure_root_on_path() -> None:
    """The graph builder shells out to ROOT (`root`, `root-config`). A portal-spawned
    service has a minimal PATH, so locate ROOT once via a login shell and extend it."""
    if shutil.which("root"):
        return
    try:
        found = subprocess.run(["/bin/zsh", "-lc", "command -v root"],
                               capture_output=True, text=True, timeout=15).stdout.strip()
        if found:
            os.environ["PATH"] = str(Path(found).parent) + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass  # graph build will report the failure


_nplib_done = False


def _ensure_nplib_dir() -> None:
    """build_graph_model runs ROOT, and its env setup rglob's the WHOLE ~/Research
    tree for libNPCore.dylib on EVERY call (~1.2s of scandir). Pin NPLib_DIR once so
    that search is skipped — halves each build."""
    global _nplib_done
    if _nplib_done or os.environ.get("NPLib_DIR"):
        _nplib_done = True
        return
    _nplib_done = True
    for base in (os.environ.get("NPTOOL_ROOT"), str(Path.home() / "Research")):
        if not base:
            continue
        try:
            hit = next(Path(base).rglob("libNPCore.dylib"), None) or next(Path(base).rglob("libNPCore.so"), None)
        except OSError:
            hit = None
        if hit:
            os.environ["NPLib_DIR"] = str(hit.parent.parent)
            return


def build_configure_router(*, lilak_path, identity: Callable, data_root=None, service=None) -> APIRouter:
    LILAK_PATH = Path(lilak_path).expanduser().resolve()
    MACROS_DIR = LILAK_PATH / "macros"

    # per-user Home-tab state (the loaded flow, …) so a refresh on ANY tab — and a
    # different device / re-login — comes back to the same graph. Stored server-side
    # under <PORTAL_DATA_ROOT>/<service>/home_state/<user_key>.json (keyed by email,
    # like the Files workspace), not in the browser.
    _service = service or os.environ.get("PORTAL_SERVICE", "analysis")
    _default_root = Path(__file__).resolve().parents[2] / "data"
    STATE_DIR = Path(data_root or os.environ.get("PORTAL_DATA_ROOT", _default_root)) / _service / "home_state"

    def _state_file(email: str) -> Path:
        return STATE_DIR / f"{user_key_of(email)}.json"

    def _require_email(u: dict) -> str:
        if not u.get("authenticated") or not u.get("email"):
            raise HTTPException(status_code=401, detail="로그인이 필요합니다.")
        return u["email"]

    def _lilak_mod():
        _ensure_root_on_path()
        if str(MACROS_DIR) not in sys.path:
            sys.path.insert(0, str(MACROS_DIR))
        try:
            import lilak_configure_flow_editor as mod
            return mod
        except Exception as e:
            raise HTTPException(status_code=503, detail=f"LILAK macros를 불러올 수 없습니다: {e}")

    def _build_graph(content: str, hint: str, kind: str = "parameter") -> dict:
        _ensure_nplib_dir()
        build_graph_model = _lilak_mod().build_graph_model
        try:
            return build_graph_model(content, path_hint=hint, source_kind=kind)
        except Exception as e:
            raise HTTPException(status_code=422, detail=f"그래프 생성 실패: {e}")

    def safe_resolve(rel_path: str) -> Path:
        p = (LILAK_PATH / rel_path).resolve()
        if p != LILAK_PATH and LILAK_PATH not in p.parents:
            raise HTTPException(status_code=403, detail="잘못된 경로입니다.")
        return p

    router = APIRouter(prefix="/api/configure", tags=["configure"],
                       dependencies=[Depends(identity)])

    def _shape(model: dict) -> dict:
        # nodes/edges + per-class detail + run/control rows (Run card params) +
        # ALL parsed rows (the Parameter Container card lists every parameter).
        return {k: model.get(k) for k in
                ("nodes", "edges", "class_data", "run_rows", "control_rows", "rows",
                 "source_kind", "source_path", "input_file_path")}

    @router.get("/flow")
    def flow(path: str) -> dict:
        """Graph model for one LILAK parameter/macro file (path relative to $LILAK_PATH)."""
        p = safe_resolve(path)
        if not p.is_file():
            raise HTTPException(status_code=404, detail="파일을 찾을 수 없습니다.")
        return _shape(_build_graph(p.read_text(encoding="utf-8", errors="replace"), path))

    class BuildBody(BaseModel):
        content: str
        hint: str = ""

    @router.post("/build")
    def build(body: BuildBody) -> dict:
        """Graph model from raw macro CONTENT — lets the Home 탭 file browser graph a
        file from the user's workspace (read via /api/files) without a LILAK path."""
        return _shape(_build_graph(body.content, body.hint or "macro.mac"))

    class ParamEdit(BaseModel):
        group: str = ""
        name: str
        value: str
        enabled: Optional[bool] = None    # None = leave as-is; True = comment IN; False = comment OUT

    class ApplyBody(BaseModel):
        content: str
        params: list[ParamEdit] = []      # class parameter value edits (name is text-only)
        persist: dict[str, bool] = {}     # branch_name → persistency true/false
        add_tasks: list[str] = []         # task class names to append (lilak/add)
        remove_tasks: list[str] = []      # task class names to drop
        task_order: list[str] = []        # desired task order (task lilak/add rows only)
        task_classes: list[str] = []      # which lilak/add values are TASKS (from the client's model)
        want_model: bool = False          # also return the rebuilt graph (structural edits)

    @router.post("/apply")
    def apply(body: ApplyBody) -> dict:
        """Apply the Home-tab edits back onto the macro TEXT and return the new
        content (the frontend writes it via /api/files/save). Faithful round-trip:
        the file is re-parsed, only edited values change, then LILAK's own
        serializer re-emits it. Row edits use the cheap parser; the (~1s) full
        graph build only runs when the client asks for the rebuilt model."""
        mod = _lilak_mod()
        rows = mod.parse_parameter_text(body.content)

        # 1) parameter value edits + comment out/in, matched by group + name
        want = {(e.group.strip("/"), e.name): e for e in body.params}
        for r in rows:
            if r.get("kind") != "parameter":
                continue
            key = ((r.get("group") or "").strip("/"), r.get("name") or "")
            if key in want:
                e = want[key]
                r["value"] = e.value
                if e.enabled is not None:
                    # LILAK marks a commented parameter with unit "#". Enabling clears
                    # that; disabling sets enabled=False (serializer emits the # prefix).
                    if e.enabled:
                        r["enabled"] = True
                        if (r.get("unit") or "") == "#":
                            r["unit"] = ""
                    else:
                        r["enabled"] = False
                        if not (r.get("unit") or ""):
                            r["unit"] = "#"

        # 2) persistency toggles → persistency/<branch> rows (update or append)
        remaining = dict(body.persist)
        for r in rows:
            if r.get("kind") == "parameter" and (r.get("group") or "").strip("/") == "persistency":
                nm = r.get("name") or ""
                if nm in remaining:
                    r["value"] = "true" if remaining.pop(nm) else "false"
        for nm, on in remaining.items():
            rows.append({"kind": "parameter", "enabled": True, "group": "persistency",
                         "name": nm, "value": "true" if on else "false", "unit": "", "comment": ""})

        # 3) tasks: add / remove / reorder the TASK lilak/add rows (detector adds,
        #    which are also lilak/add, are left untouched and keep their position).
        is_add = lambda r: (r.get("kind") == "parameter" and (r.get("group") or "") == "lilak" and r.get("name") == "add")
        task_names = set(body.task_classes)
        add_new = set(body.add_tasks)
        if body.add_tasks or body.remove_tasks or body.task_order:
            # current task order from existing task-adds
            cur = [r.get("value") for r in rows if is_add(r) and (r.get("value") in task_names)]
            for tc in body.add_tasks:
                if tc not in cur:
                    cur.append(tc)
            cur = [tc for tc in cur if tc not in set(body.remove_tasks)]
            if body.task_order:
                rank = {tc: i for i, tc in enumerate(body.task_order)}
                cur.sort(key=lambda tc: rank.get(tc, len(rank)))
            # drop all task-add rows, remember where the last add row sat
            insert_at = None
            kept = []
            for r in rows:
                if is_add(r) and (r.get("value") in task_names or r.get("value") in add_new or r.get("value") in set(body.remove_tasks)):
                    continue  # a task-add row → removed here, re-inserted below
                kept.append(r)
            # find insertion point: right after the last surviving lilak/add (detectors)
            insert_at = len(kept)
            for i, r in enumerate(kept):
                if is_add(r):
                    insert_at = i + 1
            new_rows = [{"kind": "parameter", "enabled": True, "group": "lilak", "name": "add",
                         "value": tc, "unit": "", "comment": ""} for tc in cur]
            kept[insert_at:insert_at] = new_rows
            rows = kept

        new_content = mod.serialize_configuration_rows(rows)
        out = {"content": new_content}
        if body.want_model:   # structural edits: hand back the rebuilt graph (saves a round trip + a build)
            out["model"] = _shape(_build_graph(new_content, "macro.mac"))
        return out

    # ── available task classes (the + task picker) ────────────────────────────
    _EXCLUDE_DIRS = {"build", ".git", "node_modules", "doc", "log", "data", "macros"}
    _TASK_RE = __import__("re").compile(r"class\s+(\w+)\s*:\s*public\s+LKTask\b")
    _task_cache: dict = {}

    def _module_group(header_path: str) -> str:
        """Group a class by the LILAK module directory it lives under — the first
        path segment below $LILAK_PATH (e.g. stark/… → 'stark', atomx/… → 'atomx').
        The core tree (source/…) is grouped as 'lilak'."""
        try:
            rel = Path(header_path).resolve().relative_to(LILAK_PATH)
            seg = rel.parts[0] if rel.parts else ""
        except (ValueError, OSError):
            seg = ""
        return "lilak" if seg in ("", "source") else seg

    @router.get("/tasks")
    def task_classes() -> dict:
        """All LKTask subclasses found in the LILAK tree (header scan, cached)."""
        if "tasks" in _task_cache:
            return {"tasks": _task_cache["tasks"]}
        found = []
        for root, dirs, files in os.walk(LILAK_PATH):
            dirs[:] = [d for d in dirs if d not in _EXCLUDE_DIRS and not d.startswith(".")]
            for f in files:
                if not (f.endswith(".h") or f.endswith(".hh")):
                    continue
                p = Path(root) / f
                try:
                    m = _TASK_RE.search(p.read_text(encoding="utf-8", errors="ignore"))
                except OSError:
                    continue
                if m:
                    found.append({"class_name": m.group(1), "header_path": str(p),
                                  "group": _module_group(str(p))})
        found.sort(key=lambda x: (x["group"] != "lilak", x["group"], x["class_name"]))
        _task_cache["tasks"] = found
        return {"tasks": found}

    @router.get("/branch-tasks")
    def branch_tasks(branch: str, cls: str) -> dict:
        """Task classes that USE a given output branch (branch_*.par scan) — the
        output-branch card's picker. `cls` is the branch's container class name."""
        try:
            res = _lilak_mod().find_matching_classes_for_branch(branch, cls)
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"브랜치 태스크 조회 실패: {e}")
        tasks = [{"class_name": e.get("name"), "header_path": e.get("path", ""),
                  "group": _module_group(e.get("path", ""))}
                 for e in (res.get("entries") or [])]
        return {"tasks": tasks}

    # ── per-user Home-tab state ───────────────────────────────────────────────
    @router.get("/state")
    def get_state(u: dict = Depends(identity)) -> dict:
        email = _require_email(u)
        try:
            return {"state": json.loads(_state_file(email).read_text())}
        except (FileNotFoundError, ValueError, OSError):
            return {"state": {}}

    class StateBody(BaseModel):
        flow: Optional[str] = None      # loaded flow path (workspace-virtual)

    @router.put("/state")
    def put_state(body: StateBody, u: dict = Depends(identity)) -> dict:
        email = _require_email(u)
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        state = {"flow": body.flow}
        _state_file(email).write_text(json.dumps(state, indent=2))
        return {"ok": True, "state": state}

    return router
