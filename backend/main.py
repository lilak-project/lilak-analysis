"""analysis backend — minimal FastAPI shell.

Identifies the portal user (SSO) and serves the built frontend. Add feature
routers under routes/ and include them here as the tabs get real content.
"""
from pathlib import Path

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from portal_auth import identity, list_accounts
from layout import build_layout_router
from parameter import build_parameter_router
from files import build_files_router
from configure import build_configure_router
from run import build_run_router

app = FastAPI(title="analysis")

app.add_middleware(
    CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"],
)

# Configurable tab / menu-bar layout — the SAME source the Settings 탭 and the portal
# Manage UI edit. defaults is this service's code-provided layout (single-panel
# tabs); a tab given rail menu items in the editor renders the kit Rail.
_LAYOUT_DEFAULT = {"tabs": [
    {"id": "home", "icon": "play"},
    {"id": "param", "icon": "sliders"},
    {"id": "files", "icon": "folder"},
    {"id": "2dviewer", "icon": "chart-line"},
    {"id": "3dviewer", "icon": "cube"},
    {"id": "set", "icon": "settings", "codeMenu": [
        {"id": "account", "label": "계정", "icon": "user"},
        {"id": "users", "label": "사용자 관리", "icon": "users"},
        {"id": "tabs", "label": "탭", "icon": "browse"},
    ]},
]}
app.include_router(build_layout_router(
    path=Path(__file__).resolve().parents[1] / "data" / "layout.json",
    identity=identity, defaults=_LAYOUT_DEFAULT))

# Built-in LILAK 파라미터 editor — browse/edit .mac/.par files under $LILAK_PATH
# (set in the manifest's start.env; defaults to ~/Research/lilak).
import os
_LILAK_PATH = os.environ.get("LILAK_PATH") or str(Path.home() / "Research" / "lilak")
app.include_router(build_parameter_router(lilak_path=_LILAK_PATH, identity=identity))

# Built-in Files tab — per-user workspaces + shared folders + quotas under
# <PORTAL_DATA_ROOT>/analysis/{user,shared}/ (see files.py).
app.include_router(build_files_router(identity=identity, list_accounts=list_accounts))

# Home 탭 configure — serves the `lilak configure` flow graph (reuses LILAK's own
# build_graph_model from $LILAK_PATH/macros; the React Flow UI lives in HomeTab.jsx).
app.include_router(build_configure_router(lilak_path=_LILAK_PATH, identity=identity))

# Home 탭 run — execute a LILAK macro (root -l run_lilak.C) and stream logs; output
# .root lands in the user's workspace (see run.py). RUNNER=local|sci.
app.include_router(build_run_router(lilak_path=_LILAK_PATH, identity=identity))


@app.get("/api/health")
def health():
    return {"ok": True, "service": "analysis"}


@app.get("/api/whoami")
def whoami(user: dict = Depends(identity)):
    """Portal identity of the caller (advisory; entry is gated by the portal)."""
    return user


# Serve the built frontend (frontend/dist) behind the portal.
DIST = Path(__file__).resolve().parents[1] / "frontend" / "dist"
if DIST.is_dir():
    app.mount("/", StaticFiles(directory=DIST, html=True), name="frontend")
