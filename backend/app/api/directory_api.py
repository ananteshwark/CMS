"""Admin endpoints for directory sync and the access review (R9).

The shape here is deliberate: **test, then plan, then apply**. A sync against a
real directory is where the search base turns out to be one OU too high, and an
administrator should meet that as a list of names on a screen rather than as a
support queue full of people who cannot sign in. So the plan endpoint changes
nothing and the apply endpoint runs the same plan again server-side — the
browser cannot hand back an edited one.
"""
from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import require_admin
from ..database import get_db
from ..models import User
from ..services import access_review, directory

router = APIRouter(prefix="/directory", tags=["directory"])


@router.get("/status")
def status(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    """Whether sync is configured, and what the last run did."""
    return {
        "enabled": directory.is_enabled(db),
        "configured": bool(directory.config(db)["uri"]),
        "last_sync": directory.last_sync(db),
        "grantable_roles": list(directory.GRANTABLE_ROLES),
    }


@router.post("/test")
def test(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    """Bind and search, reporting what came back. Changes nothing."""
    return directory.test_connection(db)


@router.get("/plan")
def preview(db: Session = Depends(get_db), user: User = Depends(require_admin)):
    """What a sync would do right now.

    `actor_id` is the administrator asking, so the plan can tell them if the run
    would close their own account — the one mistake there is no way back from on
    a machine with no network.
    """
    try:
        return directory.plan(db, actor_id=user.id)
    except directory.DirectoryError as exc:
        raise HTTPException(400, str(exc))


@router.post("/sync")
def sync(db: Session = Depends(get_db), user: User = Depends(require_admin)):
    """Run the sync. The plan is recomputed here, not taken from the caller."""
    try:
        report = directory.apply(db, actor_id=user.id)
    except directory.DirectoryError as exc:
        raise HTTPException(400, str(exc))
    log_action(db, "settings", 0, "DIRECTORY_SYNC", user_id=user.id,
               field="result", new_value=report.get("message", ""))
    db.commit()
    if not report.get("ok"):
        # A blocked run is reported as a refusal, not as a quiet success with
        # zero changes — the difference matters to whoever pressed the button.
        raise HTTPException(409, report.get("message", "The sync did not run."))
    return report


@router.get("/access-review")
def access_review_summary(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    return {"summary": access_review.summary(db), "rows": access_review.rows(db)}


@router.get("/access-review.csv")
def access_review_csv(db: Session = Depends(get_db), user: User = Depends(require_admin)):
    """The export an auditor asked for.

    Recorded in the audit log: a full list of who can reach the system is worth
    knowing the distribution of, and "who exported it and when" is the first
    thing asked if it turns up somewhere it should not.
    """
    text = access_review.csv_text(db)
    log_action(db, "settings", 0, "ACCESS_REVIEW_EXPORT", user_id=user.id)
    db.commit()
    return Response(
        content=text, media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{access_review.filename()}"'},
    )
