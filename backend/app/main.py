"""FastAPI application entry point."""
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy.orm import Session

from .auth import require_admin, require_page

from . import runtime
from .config import settings
from .database import SessionLocal, engine, get_db
from .models import PromptTemplate
from .api import (
    ai_governance_api,
    audit_api,
    auth_api,
    authoring_api,
    api_tokens_api,
    approval_action_api,
    clauses_api,
    compliance_api,
    contracts_api,
    custom_fields_api,
    dashboard_api,
    addin_api,
    directory_api,
    rehearsal_api,
    fx_api,
    delegations_api,
    esign_api,
    internal_entities_api,
    departments_api,
    duplicates_api,
    ingestion_api,
    notifications_api,
    obligations_api,
    payments_api,
    portfolio_api,
    public_api,
    redaction_api,
    report_builder_api,
    reports_api,
    repository_ai_api,
    retention_api,
    requests_api,
    rules_api,
    saved_filters_api,
    service_levels_api,
    settings_api,
    tasks_api,
    tags_api,
    contract_action_api,
    vendor_api,
    vendors_api,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
log = logging.getLogger(__name__)


def ensure_default_prompt() -> None:
    """Seed the versioned Claude extraction prompt on first boot."""
    db = SessionLocal()
    try:
        if db.query(PromptTemplate).count() == 0:
            path = Path(__file__).parent / "prompts" / "contract_extraction_v1.md"
            db.add(PromptTemplate(
                name="contract_extraction", version=1,
                content=path.read_text(), is_active=True,
            ))
            db.commit()
            log.info("Seeded default extraction prompt (v1)")
    finally:
        db.close()


def ensure_internal_entities() -> None:
    """One‑time migration: if the internal‑entity master is empty, seed it from
    the legacy `organization_entities` setting so existing config carries over."""
    from .models import InternalEntity
    from .services.org_entities import parse_entities
    from .services.settings_store import get_setting
    db = SessionLocal()
    try:
        if db.query(InternalEntity).count() == 0:
            names = parse_entities(get_setting(db, "organization_entities"))
            for name in names:
                db.add(InternalEntity(name=name, aliases=[]))
            if names:
                db.commit()
                log.info("Seeded %d internal entities from organization_entities setting", len(names))
    finally:
        db.close()


# Users that should always hold the top-level SUPER_ADMIN role. Promotion is
# idempotent and only applies to an already-provisioned account (we never create
# a login here) — safe to run on every boot.
SUPER_ADMIN_EMAILS = ("ananteshwar.m@ikshealth.com",)


def ensure_super_admins() -> None:
    """Promote the designated operator account(s) to SUPER_ADMIN if present."""
    from .models import User, UserRole
    db = SessionLocal()
    try:
        for email in SUPER_ADMIN_EMAILS:
            user = db.query(User).filter(User.email == email).first()
            if user is not None and user.role != UserRole.SUPER_ADMIN:
                user.role = UserRole.SUPER_ADMIN
                db.commit()
                log.info("Promoted %s to SUPER_ADMIN", email)
    finally:
        db.close()


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Creating the tables and migrating them is one locked operation: several
    # workers booting together would otherwise race inside create_all.
    from .migrations import prepare_schema
    prepare_schema()
    ensure_default_prompt()
    ensure_internal_entities()
    ensure_super_admins()

    # Reconcile the application version / build counter with the deployed commit
    # (auto-increments the build number when a new build is deployed).
    try:
        from .database import SessionLocal
        from .services.version import sync_version

        db = SessionLocal()
        try:
            sync_version(db)
        finally:
            db.close()
    except Exception:
        log.exception("Version sync failed (non-fatal)")

    background_enabled = os.environ.get("CMS_BACKGROUND_SERVICES", "true").lower() == "true"

    def start_background() -> None:
        from .services.extraction_worker import extraction_queue, start_worker
        from .services.gdrive import GoogleDriveWatcher
        from .services.mailbox import MailboxWatcher
        from .services.scheduler import start_scheduler
        from .services.watcher import FolderWatcher

        start_worker()
        runtime.watcher_instance = FolderWatcher(extraction_queue)
        runtime.watcher_instance.start()
        runtime.gdrive_watcher_instance = GoogleDriveWatcher(extraction_queue)
        runtime.gdrive_watcher_instance.start()
        runtime.mailbox_watcher_instance = MailboxWatcher(extraction_queue)
        runtime.mailbox_watcher_instance.start()
        runtime.scheduler_instance = start_scheduler()

    def stop_background() -> None:
        if runtime.watcher_instance is not None:
            runtime.watcher_instance.stop()
            runtime.watcher_instance = None
        if runtime.gdrive_watcher_instance is not None:
            runtime.gdrive_watcher_instance.stop()
            runtime.gdrive_watcher_instance = None
        if runtime.mailbox_watcher_instance is not None:
            runtime.mailbox_watcher_instance.stop()
            runtime.mailbox_watcher_instance = None
        if runtime.scheduler_instance is not None:
            from .services.scheduler import stop_scheduler
            stop_scheduler()
            runtime.scheduler_instance = None

    if background_enabled:
        # Exactly one worker runs these (R4). Every worker asks; the one that
        # wins the lock runs them and the rest serve HTTP only, which is what
        # makes `--workers N` safe — previously a second worker meant a second
        # scheduler and the nightly reminders going out twice.
        from .services.leader import BackgroundServices

        runtime.background_services = BackgroundServices(engine, start_background, stop_background)
        runtime.background_services.begin()
    yield
    if runtime.background_services is not None:
        runtime.background_services.end()
        runtime.background_services = None


app = FastAPI(title=settings.APP_NAME, lifespan=lifespan)

def _cors_origins() -> list[str]:
    origins = [settings.APP_BASE_URL]
    if settings.is_development:
        origins.append("http://localhost:5173")
    return origins


app.add_middleware(
    CORSMiddleware,
    # The Vite dev origin used to be trusted unconditionally, in production,
    # with credentials — so anything a signed-in user could be induced to load
    # on localhost:5173 could read authenticated responses. It is now only
    # trusted when ENV=development.
    allow_origins=_cors_origins(),
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
    # Response headers are hidden from JS cross-origin unless named here. The
    # sliding session is delivered in one, so without this the client silently
    # never sees a refreshed token and users get logged out on the hour.
    expose_headers=["X-Refresh-Token"],
)


@app.middleware("http")
async def _observability(request, call_next):
    """Record per-route latency/counts and stamp a response-time header."""
    import time as _time

    from .services import metrics

    start = _time.perf_counter()
    response = await call_next(request)
    elapsed_ms = (_time.perf_counter() - start) * 1000
    # Use the matched route template (not the raw path) to keep cardinality low.
    route = request.scope.get("route")
    label = getattr(route, "path", None) or request.url.path
    metrics.record(f"{request.method} {label}", response.status_code, elapsed_ms)
    response.headers["X-Response-Time-ms"] = f"{elapsed_ms:.1f}"
    # Defense-in-depth security headers. nginx sets these for the served SPA
    # (see docs/DEPLOYMENT.md — that is where they do the real work, since the
    # HTML document and every asset come from nginx); setting them here too
    # covers direct-to-backend access and dev.
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    # Deliberately NOT `default-src 'none'`, tempting as it is here. Several
    # endpoints return a PDF via FileResponse, and default-src also covers
    # object-src, which is what the browser's built-in PDF viewer renders
    # through. Those endpoints need a bearer token today, so nothing can
    # navigate to them directly and the point is moot — but moving auth to
    # cookies would make direct navigation possible and turn this into silently
    # broken downloads. These three directives carry the protection that
    # actually applies to an API response and none of that risk.
    response.headers.setdefault(
        "Content-Security-Policy",
        "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    return response

# Router -> page key from services/page_access.PAGES, or None for routers that
# are not behind a single page.
#
# A key here makes the admin's Page Access setting enforced for that router, on
# top of the endpoints' own role gates (see auth.require_page — it can only
# restrict). Routers are listed with None where a page gate would be wrong
# rather than omitted, so adding a router forces the question to be answered:
#
#   auth_api          sign-in and the user directory; gating it would lock
#                     people out of the app they are being denied a page in.
#   settings_api      serves /settings/page-access itself, which every client
#                     reads to build its navigation. Gating it on "settings"
#                     (admin-only) would break the nav for everyone else.
#   authoring_api     one router behind five pages (authoring, drafts,
#                     templates, redline, reviews) with different role sets; a
#                     single router-level key would be wrong for four of them.
#   reports_api       also serves /search, which is used from pages other than
#                     Reports.
#   public_api        authenticated by API token, not by a user role.
#   the remainder     shared lookups (departments, tags, saved filters,
#                     notifications, custom fields, FX, ...) read from many
#                     pages; they have no single owning page.
ROUTER_PAGES: list[tuple[object, str | None]] = [
    (auth_api.router, None),
    (ingestion_api.router, "ingestion"),
    (contracts_api.router, "contracts"),
    (duplicates_api.router, "duplicates"),
    (vendors_api.router, "vendors"),
    (departments_api.router, None),
    (rules_api.router, "rules"),
    (dashboard_api.router, "dashboard"),
    (reports_api.router, None),
    (settings_api.router, None),
    (tags_api.router, None),
    (saved_filters_api.router, None),
    (retention_api.router, "retention"),
    (notifications_api.router, None),
    (audit_api.router, "audit"),
    (authoring_api.router, None),
    (clauses_api.router, "clauses"),
    (contract_action_api.router, "contracts"),
    (vendor_api.router, "vendors"),
    (esign_api.router, "signatures"),
    # No page guard: this is somebody arranging their own absence, and the
    # person who most needs it is the one about to stop being here.
    (delegations_api.router, None),
    (internal_entities_api.router, None),
    (requests_api.router, "requests"),
    (tasks_api.router, "tasks"),
    (repository_ai_api.router, "repository_ai"),
    (obligations_api.router, "obligations"),
    (payments_api.router, None),
    (custom_fields_api.router, None),
    (report_builder_api.router, "report_builder"),
    (public_api.router, None),
    (api_tokens_api.router, None),
    (directory_api.router, None),
    # No page key: the task pane is not a page in this application, and
    # gating it behind one would make the add-in vanish for anybody whose
    # role happens not to include it.
    (addin_api.router, None),
    # Admin-only and read-only; it hangs off the reminder-rules page.
    (rehearsal_api.router, "rules"),
    (compliance_api.router, None),
    (fx_api.router, None),
    (approval_action_api.router, None),
    (ai_governance_api.router, "ai_governance"),
    (portfolio_api.router, "portfolio"),
    (service_levels_api.router, None),
    (redaction_api.router, "contracts"),
    (service_levels_api.report_router, "leakage"),
]

for router, page_key in ROUTER_PAGES:
    app.include_router(
        router,
        prefix=settings.API_PREFIX,
        dependencies=[Depends(require_page(page_key))] if page_key else [],
    )


@app.get("/api/health")
def health():
    """Liveness — the process is up."""
    return {"status": "ok"}


@app.get("/api/version")
def version():
    """Application version (MAJOR.MINOR.BUILD) — public, shown in the UI."""
    from .services.version import get_version

    return get_version()


@app.get("/api/branding")
def branding(db: Session = Depends(get_db)):
    """The deployment's own name and whether it has a logo — public.

    Public because the sign-in page is the first thing anybody sees, and a
    brand that only appeared after authentication would be missing from the one
    screen that most needs to say whose system this is. Nothing here is a
    secret: it is the name and mark an organisation puts on its own front door.
    """
    from .services.branding import brand

    return brand(db)


@app.get("/api/branding/logo")
def branding_logo(which: str = "logo", db: Session = Depends(get_db)):
    """The logo, or its square favicon rendition — public, for the same reason.

    Cached hard and busted by the ``v`` the caller appends from /api/branding:
    the URL is otherwise identical across a replacement, and a logo that only
    changes after a browser decides to re-check reads as the upload not having
    worked.
    """
    from fastapi import Response

    from .services.branding import image_bytes

    data = image_bytes(db, "favicon" if which == "favicon" else "logo")
    if not data:
        raise HTTPException(404, "No logo is configured.")
    return Response(content=data, media_type="image/png",
                    headers={"Cache-Control": "public, max-age=31536000, immutable"})


@app.get("/api/metrics")
def metrics(_: object = Depends(require_admin)):
    """In-process request metrics (admin) for basic observability."""
    from .services.metrics import snapshot
    return snapshot()


@app.get("/api/health/ready")
def readiness():
    """Readiness — dependencies (the database) are reachable."""
    from fastapi import Response
    from sqlalchemy import text

    from .database import engine

    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return {"status": "ready", "database": "ok"}
    except Exception as exc:
        return Response(
            content=f'{{"status": "not_ready", "database": "error: {exc}"}}',
            media_type="application/json", status_code=503,
        )
