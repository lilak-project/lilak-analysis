"""files.py — reusable per-user file management router (the Files tab).

Drop-in, like community.py / parameter.py: build a router and include it.

    from files import build_files_router
    app.include_router(build_files_router(identity=identity))

A web port of nptoy's workspace/browse/settings trio, generalised for any portal
service. All state lives under `<PORTAL_DATA_ROOT>/<PORTAL_SERVICE>/`:

    user/<user_key>/    personal workspace (scripts, data — later: run outputs)
    shared/<folder>/    shared folders; each carries a hidden .meta.json
                        {owner_key, owner_name, open, created}
    settings.json       manager-editable quotas: global per-user default,
                        per-user overrides, one shared-tree quota

The API speaks VIRTUAL paths with a root as the first segment:
    home/…              the caller's own workspace          (full RW)
    shared/…            the shared tree                     (see rules below)
    users/<key>/…       any user's workspace                (manager only)

Shared-folder rules: any user may create a top-level shared folder and becomes
its owner. Inside a folder: owner + managers always have write; `open` folders
grant write to everyone; everyone can read/download/copy from any shared folder.
Renaming/deleting the folder itself: owner or manager.

Quota gates run before every write: `home`/`users` writes are gated by that
user's quota (whole user dir, nptoy-style); `shared` writes by the shared quota.

NOTE: no `from __future__ import annotations` here — on this stack (Python 3.14 +
FastAPI 0.138) stringized annotations make FastAPI mis-read the closure-local
Pydantic body models as query params (every POST 422s). PEP 649 lazy annotations
(the 3.14 default) resolve closure locals fine.
"""
import hashlib
import io
import json
import re
import shutil
import threading
import time
import zipfile
from pathlib import Path
from typing import Callable, Optional

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form
from fastapi.responses import FileResponse, StreamingResponse
from lilak_portal_auth import require_reach
from pydantic import BaseModel

# ── text preview (nptoy browse.py) ────────────────────────────────────────────
TEXT_EXT = {
    ".txt", ".mac", ".par", ".conf", ".config", ".json", ".log", ".csv", ".tsv",
    ".md", ".c", ".cc", ".cpp", ".hh", ".h", ".py", ".sh", ".dat", ".gdml",
    ".xml", ".cfg", ".ini", ".yaml", ".yml", ".C", ".geo",
}
TEXT_MAX = 512 * 1024          # inline preview / editor cap
UPLOAD_MAX = 512 * 1024 * 1024  # hard per-file upload cap (quota still applies)
META_NAME = ".meta.json"

# knob → (default, min, max) — bounds keep a fat-fingered edit from bricking things.
_SPEC = {
    "user_quota_bytes": (1024 * 1024 * 1024, 16 * 1024 * 1024, 1024 ** 4),      # 1 GB
    "shared_quota_bytes": (10 * 1024 * 1024 * 1024, 16 * 1024 * 1024, 1024 ** 4),  # 10 GB
}


def user_key_of(email: str) -> str:
    """Stable, filesystem-safe per-user workspace id (same derivation as nptoy)."""
    slug = re.sub(r"[^a-zA-Z0-9._-]", "_", email.strip().lower())[:48] or "user"
    digest = hashlib.sha256(email.strip().lower().encode()).hexdigest()[:8]
    return f"{slug}-{digest}"


def dir_size(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def _safe_name(name: str) -> str:
    """One path segment: no separators, no dot-dot, no hidden files."""
    name = (name or "").strip().replace("\\", "/").split("/")[-1]
    if not name or name in {".", ".."} or name.startswith("."):
        raise HTTPException(status_code=400, detail="사용할 수 없는 이름입니다.")
    return name


def build_files_router(*, identity: Callable, data_root=None, service=None,
                       list_accounts: Optional[Callable] = None) -> APIRouter:
    import os

    service = service or os.environ.get("PORTAL_SERVICE", "analysis")
    default_root = Path(__file__).resolve().parents[2] / "data"
    DATA_ROOT = Path(data_root or os.environ.get("PORTAL_DATA_ROOT", default_root)) / service
    USERS_ROOT = DATA_ROOT / "user"
    SHARED_ROOT = DATA_ROOT / "shared"
    SETTINGS_PATH = DATA_ROOT / "settings.json"
    _lock = threading.Lock()

    # ── settings (nptoy settings.py, trimmed to quotas) ───────────────────────
    def _clamp(key: str, v) -> Optional[int]:
        _, lo, hi = _SPEC[key]
        try:
            return max(lo, min(hi, int(v)))
        except (TypeError, ValueError):
            return None

    def _load_raw() -> dict:
        try:
            return json.loads(SETTINGS_PATH.read_text())
        except (FileNotFoundError, ValueError, OSError):
            return {}

    def _write_raw(raw: dict) -> None:
        SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
        SETTINGS_PATH.write_text(json.dumps(raw, indent=2))

    def _globals(raw: Optional[dict] = None) -> dict:
        raw = _load_raw() if raw is None else raw
        out = {k: d for k, (d, _, _) in _SPEC.items()}
        for k in _SPEC:
            if raw.get(k) is not None:
                c = _clamp(k, raw[k])
                if c is not None:
                    out[k] = c
        return out

    def user_quota(user_key: Optional[str] = None) -> int:
        with _lock:
            raw = _load_raw()
            if user_key:
                u = (raw.get("users", {}) or {}).get(user_key, {})
                if u.get("user_quota_bytes") is not None:
                    c = _clamp("user_quota_bytes", u["user_quota_bytes"])
                    if c is not None:
                        return c
            return _globals(raw)["user_quota_bytes"]

    def shared_quota() -> int:
        with _lock:
            return _globals()["shared_quota_bytes"]

    def settings_update(patch: dict) -> dict:
        with _lock:
            raw = _load_raw()
            for k, v in patch.items():
                if k in _SPEC and v is not None:
                    c = _clamp(k, v)
                    if c is not None:
                        raw[k] = c
            _write_raw(raw)
            return _globals(raw)

    def set_user_limit(user_key: str, quota_bytes) -> dict:
        """Set (or clear, with None) a per-user quota override."""
        with _lock:
            raw = _load_raw()
            users = raw.setdefault("users", {})
            u = users.setdefault(user_key, {})
            if quota_bytes in (None, ""):
                u.pop("user_quota_bytes", None)
            else:
                c = _clamp("user_quota_bytes", quota_bytes)
                if c is not None:
                    u["user_quota_bytes"] = c
            if not u:
                users.pop(user_key, None)
            _write_raw(raw)
            return users.get(user_key, {})

    def user_overrides() -> dict:
        with _lock:
            return _load_raw().get("users", {}) or {}

    # ── system mounts: manager-configured host dirs exposed read-only as a
    #    `system/<name>` root (e.g. a shared data collection outside the portal). ──
    def system_mounts() -> list:
        with _lock:
            raw = _load_raw()
        out = []
        for m in (raw.get("system_mounts") or []):
            if m.get("name") and m.get("path"):
                out.append({"name": m["name"], "path": m["path"], "ro": bool(m.get("ro", True))})
        return out

    def _mount(name: str) -> Optional[dict]:
        for m in system_mounts():
            if m["name"] == name:
                return m
        return None

    def set_system_mounts(mounts) -> list:
        clean, seen = [], set()
        for m in (mounts or []):
            name = re.sub(r"[^a-zA-Z0-9._-]", "_", str(m.get("name", "")).strip())[:48]
            path = str(m.get("path", "")).strip()
            if not name or not path or name in seen:
                continue
            seen.add(name)
            clean.append({"name": name, "path": path, "ro": bool(m.get("ro", True))})
        with _lock:
            raw = _load_raw()
            raw["system_mounts"] = clean
            _write_raw(raw)
        return clean

    # ── identity glue ──────────────────────────────────────────────────────────
    def require_user(u: dict = Depends(identity)) -> dict:
        if not u.get("authenticated") or not u.get("email"):
            raise HTTPException(status_code=401, detail="로그인이 필요합니다.")
        return {**u, "user_key": user_key_of(u["email"]),
                "is_manager": (u.get("role") or "") == "manager"}

    def require_manager(u: dict = Depends(require_user)) -> dict:
        if not u["is_manager"]:
            raise HTTPException(status_code=403, detail="관리자만 사용할 수 있습니다.")
        return u

    def account_names() -> dict:
        """user_key -> {username, name, email} from the portal DB (best effort)."""
        out: dict = {}
        for a in (list_accounts() if list_accounts else []):
            email = (a.get("email") or "").strip()
            if email:
                out[user_key_of(email)] = {
                    "username": a.get("username"),
                    "name": a.get("display_name") or a.get("username"),
                    "email": email,
                }
        return out

    # ── shared-folder meta ─────────────────────────────────────────────────────
    def shared_meta(folder: Path) -> dict:
        try:
            return json.loads((folder / META_NAME).read_text())
        except (FileNotFoundError, ValueError, OSError):
            return {}

    def shared_top(p: Path) -> Optional[Path]:
        """The top-level shared folder containing p (None for the shared root)."""
        base = SHARED_ROOT.resolve()
        rp = p.resolve()
        if rp == base:
            return None
        while rp.parent != base:
            rp = rp.parent
        return rp

    # ── virtual path resolution ───────────────────────────────────────────────
    class Ctx(BaseModel):
        root: str                 # home | shared | users
        abs: str                  # resolved absolute path
        quota_key: Optional[str]  # user_key whose quota gates writes (None → shared)

        @property
        def path(self) -> Path:
            return Path(self.abs)

    def resolve(user: dict, vpath: str, *, write: bool = False) -> Ctx:
        """Map a virtual path onto disk and enforce read/write permission."""
        vpath = (vpath or "").strip().strip("/")
        parts = [s for s in vpath.split("/") if s]
        if not parts:
            raise HTTPException(status_code=400, detail="루트에서는 할 수 없는 작업입니다.")
        root, rest = parts[0], parts[1:]

        if root == "home":
            base, quota_key = USERS_ROOT / user["user_key"], user["user_key"]
        elif root == "users":
            if not user["is_manager"]:
                raise HTTPException(status_code=403, detail="관리자만 접근할 수 있습니다.")
            if not rest:
                raise HTTPException(status_code=400, detail="사용자를 지정하세요.")
            base, quota_key = USERS_ROOT / rest[0], rest[0]
            rest = rest[1:]
        elif root == "shared":
            base, quota_key = SHARED_ROOT, None
        elif root == "system":
            if not rest:
                raise HTTPException(status_code=400, detail="마운트를 지정하세요.")
            m = _mount(rest[0])
            if not m:
                raise HTTPException(status_code=404, detail="시스템 공유를 찾을 수 없습니다.")
            base, quota_key = Path(m["path"]).expanduser(), None
            rest = rest[1:]
            if write and m.get("ro", True):
                raise HTTPException(status_code=403, detail="읽기 전용 시스템 공유입니다.")
        else:
            raise HTTPException(status_code=404, detail="알 수 없는 경로입니다.")

        if root != "system":
            base.mkdir(parents=True, exist_ok=True)   # external mounts are not created
        rbase = base.resolve()
        p = (rbase / "/".join(rest)).resolve() if rest else rbase
        if p != rbase and rbase not in p.parents:
            raise HTTPException(status_code=403, detail="잘못된 경로입니다.")
        if p.name == META_NAME:
            raise HTTPException(status_code=403, detail="잘못된 경로입니다.")

        if write and root == "shared":
            top = shared_top(p)
            if top is None:
                # writing AT the shared root = creating/renaming/deleting a top folder,
                # handled by dedicated routes; generic writes need a folder context.
                raise HTTPException(status_code=403, detail="공유 루트에는 폴더만 만들 수 있습니다.")
            meta = shared_meta(top)
            if not (user["is_manager"] or meta.get("open")
                    or meta.get("owner_key") == user["user_key"]):
                raise HTTPException(status_code=403, detail="이 공유 폴더에는 쓰기 권한이 없습니다.")
        return Ctx(root=root, abs=str(p), quota_key=quota_key)

    # ── quota gate ────────────────────────────────────────────────────────────
    def usage_of(ctx: Ctx) -> tuple[int, int]:
        """(usage, quota) of the tree whose budget gates writes at ctx."""
        if ctx.root == "shared":
            return dir_size(SHARED_ROOT), shared_quota()
        if ctx.root == "system":
            return 0, 1 << 62   # external mount — no portal quota
        return dir_size(USERS_ROOT / ctx.quota_key), user_quota(ctx.quota_key)

    def gate_quota(ctx: Ctx, incoming: int = 0, user: Optional[dict] = None) -> None:
        if (user and user.get("is_manager")) or ctx.root == "system":
            return   # managers are unlimited; system mounts have no portal quota
        usage, quota = usage_of(ctx)
        if usage + incoming > quota:
            raise HTTPException(status_code=413, detail="용량 한도를 초과합니다. 파일을 정리하거나 관리자에게 문의하세요.")

    # ── router ────────────────────────────────────────────────────────────────
    router = APIRouter(prefix="/api/files", tags=["files"])

    def _entry(user: dict, vparent: str, f: Path) -> Optional[dict]:
        if f.name == META_NAME:
            return None
        try:
            st = f.stat()
        except OSError:
            return None
        is_dir = f.is_dir()
        e = {"name": f.name, "path": f"{vparent}/{f.name}".strip("/"), "is_dir": is_dir,
             "size": dir_size(f) if is_dir else st.st_size, "mtime": st.st_mtime}
        if vparent == "shared" and is_dir:
            meta = shared_meta(f)
            e["owner"] = meta.get("owner_name") or ""
            e["open"] = bool(meta.get("open"))
            e["mine"] = meta.get("owner_key") == user["user_key"]
        return e

    @router.get("")
    def list_dir(path: str = "", user: dict = Depends(require_user)) -> dict:
        vpath = (path or "").strip().strip("/")
        usage = dir_size(USERS_ROOT / user["user_key"])
        quota = user_quota(user["user_key"])
        if not vpath:  # virtual root: the three top-level areas
            (USERS_ROOT / user["user_key"]).mkdir(parents=True, exist_ok=True)
            SHARED_ROOT.mkdir(parents=True, exist_ok=True)
            entries = [
                {"name": "home", "path": "home", "is_dir": True, "root": True,
                 "size": usage, "mtime": 0},
                {"name": "shared", "path": "shared", "is_dir": True, "root": True,
                 "size": dir_size(SHARED_ROOT), "mtime": 0},
            ]
            if user["is_manager"]:
                entries.append({"name": "users", "path": "users", "is_dir": True,
                                "root": True, "size": dir_size(USERS_ROOT), "mtime": 0})
            if system_mounts():
                entries.append({"name": "system", "path": "system", "is_dir": True,
                                "root": True, "size": 0, "mtime": 0})
            return {"path": "", "entries": entries, "usage": usage, "quota": quota,
                    "writable": False}
        if vpath == "system":  # the configured host mounts, each as a read-only folder
            entries = []
            for m in system_mounts():
                p = Path(m["path"]).expanduser()
                exists = p.is_dir()
                entries.append({"name": m["name"], "path": f"system/{m['name']}", "is_dir": True,
                                "size": 0, "mtime": (p.stat().st_mtime if exists else 0),
                                "ro": m.get("ro", True), "missing": not exists})
            return {"path": "system", "entries": entries, "usage": usage, "quota": quota,
                    "writable": False}
        if vpath == "users":  # manager: every user's workspace as a folder
            if not user["is_manager"]:
                raise HTTPException(status_code=403, detail="관리자만 접근할 수 있습니다.")
            names = account_names()
            entries = []
            if USERS_ROOT.exists():
                for d in sorted(USERS_ROOT.iterdir()):
                    if d.is_dir():
                        who = names.get(d.name, {})
                        entries.append({"name": who.get("name") or d.name, "path": f"users/{d.name}",
                                        "is_dir": True, "size": dir_size(d),
                                        "mtime": d.stat().st_mtime, "user_key": d.name})
            return {"path": "users", "entries": entries, "usage": usage, "quota": quota,
                    "writable": False}

        ctx = resolve(user, vpath)
        d = ctx.path
        if not d.is_dir():
            raise HTTPException(status_code=404, detail="폴더를 찾을 수 없습니다.")
        entries = [e for e in (_entry(user, vpath, f) for f in sorted(
            d.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower()))) if e]
        # is the CURRENT dir writable for this user?
        writable = True
        meta = {}
        if ctx.root == "system":
            segs = vpath.split("/")
            m = _mount(segs[1]) if len(segs) > 1 else None
            writable = bool(m and not m.get("ro", True))   # RW only if the mount allows it
        if ctx.root == "shared":
            top = shared_top(d)
            if top is None:
                writable = user["is_manager"]  # root: folders only (POST /shared for users)
            else:
                meta = shared_meta(top)
                writable = bool(user["is_manager"] or meta.get("open")
                                or meta.get("owner_key") == user["user_key"])
        out = {"path": vpath, "entries": entries, "usage": usage, "quota": quota,
               "writable": writable}
        if ctx.root == "shared":
            out["shared_usage"], out["shared_quota"] = dir_size(SHARED_ROOT), shared_quota()
            if meta:
                out["folder"] = {"owner": meta.get("owner_name") or "",
                                 "open": bool(meta.get("open")),
                                 "mine": meta.get("owner_key") == user["user_key"]}
        return out

    def _looks_text(p: Path, size: int) -> bool:
        if p.suffix in TEXT_EXT or p.suffix.lower() in TEXT_EXT:
            return True
        if size > TEXT_MAX:
            return False
        try:
            sample = p.read_bytes()[:4096]
        except OSError:
            return False
        if b"\x00" in sample:
            return False
        try:
            sample.decode("utf-8")
            return True
        except ValueError:
            return False

    @router.get("/read")
    def read_file(path: str, user: dict = Depends(require_user)) -> dict:
        p = resolve(user, path).path
        if not p.is_file():
            raise HTTPException(status_code=404, detail="파일을 찾을 수 없습니다.")
        st = p.stat()
        info = {"name": p.name, "path": path.strip("/"), "size": st.st_size,
                "mtime": st.st_mtime, "ext": p.suffix.lstrip("."),
                "is_text": False, "content": None, "truncated": False}
        if _looks_text(p, st.st_size):
            try:
                raw = p.read_bytes()
                info["truncated"] = len(raw) > TEXT_MAX
                info["content"] = raw[:TEXT_MAX].decode("utf-8", errors="replace")
                info["is_text"] = True
            except OSError:
                pass
        return info

    @router.get("/download")
    def download(path: str, user: dict = Depends(require_user)) -> FileResponse:
        p = resolve(user, path).path
        if not p.is_file():
            raise HTTPException(status_code=404, detail="파일을 찾을 수 없습니다.")
        return FileResponse(str(p), filename=p.name, media_type="application/octet-stream")

    class PathList(BaseModel):
        paths: list[str]

    @router.post("/zip")
    def zip_paths(body: PathList, user: dict = Depends(require_user)) -> StreamingResponse:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for rel in body.paths:
                try:
                    p = resolve(user, rel).path
                except HTTPException:
                    continue
                if p.is_file():
                    z.write(p, arcname=p.name)
                elif p.is_dir():
                    for f in p.rglob("*"):
                        if f.is_file() and f.name != META_NAME:
                            z.write(f, arcname=str(Path(p.name) / f.relative_to(p)))
        buf.seek(0)
        return StreamingResponse(buf, media_type="application/zip",
                                 headers={"Content-Disposition": f'attachment; filename="{service}-files.zip"'})

    @router.post("/delete")
    def delete(body: PathList, user: dict = Depends(require_user)) -> dict:
        freed = 0
        for rel in body.paths:
            ctx = resolve(user, rel, write=True)
            p = ctx.path
            if ctx.root == "shared":
                top = shared_top(p)
                if top == p:  # deleting a whole shared folder: owner/manager only
                    meta = shared_meta(p)
                    if not (user["is_manager"] or meta.get("owner_key") == user["user_key"]):
                        raise HTTPException(status_code=403, detail="폴더 삭제는 소유자만 할 수 있습니다.")
            if (ctx.root in ("home", "users") and p == (USERS_ROOT / ctx.quota_key).resolve()):
                raise HTTPException(status_code=403, detail="루트 폴더는 삭제할 수 없습니다.")
            if not p.exists():
                continue
            sz = dir_size(p) if p.is_dir() else p.stat().st_size
            try:
                shutil.rmtree(p, ignore_errors=True) if p.is_dir() else p.unlink()
                freed += sz
            except OSError:
                pass
        return {"ok": True, "bytes_freed": freed}

    class DirOp(BaseModel):
        path: str          # parent dir (virtual)
        name: str

    @router.post("/mkdir")
    def mkdir(body: DirOp, user: dict = Depends(require_user)) -> dict:
        ctx = resolve(user, body.path + "/" + _safe_name(body.name), write=True)
        ctx.path.mkdir(parents=True, exist_ok=True)
        return {"ok": True}

    class RenameOp(BaseModel):
        path: str          # existing file/dir (virtual)
        name: str          # new basename

    @router.post("/rename")
    def rename(body: RenameOp, user: dict = Depends(require_user)) -> dict:
        ctx = resolve(user, body.path, write=True)
        p = ctx.path
        if not p.exists():
            raise HTTPException(status_code=404, detail="대상이 없습니다.")
        if ctx.root == "shared" and shared_top(p) == p:
            meta = shared_meta(p)
            if not (user["is_manager"] or meta.get("owner_key") == user["user_key"]):
                raise HTTPException(status_code=403, detail="폴더 이름 변경은 소유자만 할 수 있습니다.")
        dest = p.parent / _safe_name(body.name)
        if dest.exists():
            raise HTTPException(status_code=409, detail="같은 이름이 이미 있습니다.")
        p.rename(dest)
        return {"ok": True}

    class SaveOp(BaseModel):
        path: str          # file (virtual) — created if missing
        content: str

    @router.post("/save")
    def save_text(body: SaveOp, user: dict = Depends(require_user)) -> dict:
        ctx = resolve(user, body.path, write=True)
        p = ctx.path
        data = body.content.encode("utf-8")
        if len(data) > TEXT_MAX:
            raise HTTPException(status_code=413, detail="텍스트 저장은 512KB까지 지원합니다.")
        old = p.stat().st_size if p.is_file() else 0
        gate_quota(ctx, len(data) - old, user)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(body.content, encoding="utf-8")
        return {"ok": True, "size": len(data), "mtime": p.stat().st_mtime}

    @router.post("/upload")
    async def upload(path: str = Form(""), files: list[UploadFile] = File(...),
                     user: dict = Depends(require_user)) -> dict:
        ctx = resolve(user, path, write=True)
        d = ctx.path
        if not d.is_dir():
            raise HTTPException(status_code=404, detail="업로드할 폴더가 없습니다.")
        saved = []
        for uf in files:
            name = _safe_name(uf.filename or "file")
            dest, n = d / name, 2
            while dest.exists():
                dest = d / f"{Path(name).stem}-{n}{Path(name).suffix}"
                n += 1
            usage, quota = usage_of(ctx)   # once per file, before dest grows
            written = 0
            try:
                with dest.open("wb") as out:
                    while True:
                        chunk = await uf.read(1024 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > UPLOAD_MAX:
                            raise HTTPException(status_code=413, detail="파일이 너무 큽니다 (512MB 제한).")
                        if not user["is_manager"] and usage + written > quota:
                            raise HTTPException(status_code=413, detail="용량 한도를 초과합니다. 파일을 정리하거나 관리자에게 문의하세요.")
                        out.write(chunk)
            except HTTPException:
                dest.unlink(missing_ok=True)
                raise
            saved.append(dest.name)
        return {"ok": True, "saved": saved}

    class CopyOp(BaseModel):
        paths: list[str]   # sources (virtual, any readable root)
        dest: str          # destination dir (virtual, writable)

    @router.post("/copy")
    def copy(body: CopyOp, user: dict = Depends(require_user)) -> dict:
        """Copy files/folders across roots — the share / take mechanism."""
        dctx = resolve(user, body.dest, write=True)
        d = dctx.path
        if not d.is_dir():
            raise HTTPException(status_code=404, detail="대상 폴더가 없습니다.")
        copied = []
        for rel in body.paths:
            p = resolve(user, rel).path
            if not p.exists():
                continue
            gate_quota(dctx, dir_size(p) if p.is_dir() else p.stat().st_size, user)
            dest, n = d / p.name, 2
            while dest.exists():
                dest = d / (f"{p.stem}-{n}{p.suffix}" if p.is_file() else f"{p.name}-{n}")
                n += 1
            if p.is_dir():
                shutil.copytree(p, dest, ignore=shutil.ignore_patterns(META_NAME))
            else:
                shutil.copy2(p, dest)
            copied.append(dest.name)
        return {"ok": True, "copied": copied}

    class SharedNew(BaseModel):
        name: str
        open: bool = False   # open = everyone may write inside

    @router.post("/shared")
    def shared_create(body: SharedNew, user: dict = Depends(require_user)) -> dict:
        SHARED_ROOT.mkdir(parents=True, exist_ok=True)
        folder = SHARED_ROOT / _safe_name(body.name)
        if folder.exists():
            raise HTTPException(status_code=409, detail="같은 이름의 공유 폴더가 있습니다.")
        folder.mkdir()
        (folder / META_NAME).write_text(json.dumps({
            "owner_key": user["user_key"], "owner_name": user.get("name") or user.get("username"),
            "owner_email": user.get("email"), "open": bool(body.open), "created": time.time(),
        }, indent=2))
        return {"ok": True, "path": f"shared/{folder.name}"}

    class SharedOpen(BaseModel):
        path: str          # shared/<folder>
        open: bool

    @router.post("/shared/open")
    def shared_set_open(body: SharedOpen, user: dict = Depends(require_user)) -> dict:
        p = resolve(user, body.path).path
        if shared_top(p) != p or not p.is_dir():
            raise HTTPException(status_code=404, detail="공유 폴더가 아닙니다.")
        meta = shared_meta(p)
        if not (user["is_manager"] or meta.get("owner_key") == user["user_key"]):
            raise HTTPException(status_code=403, detail="소유자만 변경할 수 있습니다.")
        meta["open"] = bool(body.open)
        (p / META_NAME).write_text(json.dumps(meta, indent=2))
        return {"ok": True, "open": meta["open"]}

    # ── admin (manager only) ──────────────────────────────────────────────────
    @router.get("/admin")
    def admin_summary(_: dict = Depends(require_manager)) -> dict:
        names, overrides = account_names(), user_overrides()
        users = []
        if USERS_ROOT.exists():
            for d in sorted(USERS_ROOT.iterdir()):
                if d.is_dir():
                    users.append({"user_key": d.name, "bytes": dir_size(d),
                                  "quota_bytes": user_quota(d.name),
                                  "override": overrides.get(d.name, {}),
                                  **names.get(d.name, {})})
        users.sort(key=lambda u: u["bytes"], reverse=True)
        # server disk: capacity of the filesystem holding this service's data,
        # plus how much this service's data tree occupies.
        try:
            du = shutil.disk_usage(str(DATA_ROOT))
            disk = {"total": du.total, "used": du.used, "free": du.free}
        except OSError:
            disk = None
        # system mounts, annotated with existence so the UI can flag bad paths
        mounts = []
        for m in system_mounts():
            p = Path(m["path"]).expanduser()
            mounts.append({**m, "exists": p.is_dir()})
        return {"settings": _globals(),
                "shared": {"bytes": dir_size(SHARED_ROOT), "quota_bytes": shared_quota()},
                "users": users, "mounts": mounts,
                "disk": disk, "service_bytes": dir_size(DATA_ROOT)}

    class MountItem(BaseModel):
        name: str
        path: str
        ro: bool = True

    class AdminMounts(BaseModel):
        mounts: list[MountItem] = []

    @router.put("/admin/mounts")
    def admin_mounts(body: AdminMounts, _: dict = Depends(require_manager)) -> dict:
        # A mount shows a host folder through this service: only one the portal approved (Outside paths).
        for m in body.mounts:
            if m.path.strip():
                require_reach(m.path.strip(), "analysis Files: a system mount")
        saved = set_system_mounts([m.dict() for m in body.mounts])
        return {"mounts": saved}

    class AdminSettings(BaseModel):
        user_quota_bytes: Optional[int] = None
        shared_quota_bytes: Optional[int] = None

    @router.put("/admin/settings")
    def admin_settings(body: AdminSettings, _: dict = Depends(require_manager)) -> dict:
        return {"settings": settings_update(body.dict())}

    class AdminUserLimit(BaseModel):
        user_key: str
        user_quota_bytes: Optional[int] = None   # None/"" clears → global default

    @router.put("/admin/user-limit")
    def admin_user_limit(body: AdminUserLimit, _: dict = Depends(require_manager)) -> dict:
        return {"override": set_user_limit(body.user_key, body.user_quota_bytes)}

    class AdminClean(BaseModel):
        user_key: str

    @router.post("/admin/clean")
    def admin_clean(body: AdminClean, _: dict = Depends(require_manager)) -> dict:
        """Purge one user's whole workspace (files only, keeps the dir)."""
        d = USERS_ROOT / body.user_key
        freed = dir_size(d)
        if d.exists():
            for child in d.iterdir():
                try:
                    shutil.rmtree(child) if child.is_dir() else child.unlink()
                except OSError:
                    pass
        d.mkdir(parents=True, exist_ok=True)
        return {"ok": True, "bytes_freed": freed}

    return router
