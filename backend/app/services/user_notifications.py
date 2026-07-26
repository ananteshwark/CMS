"""Helper for creating in-app user notifications."""
from sqlalchemy.orm import Session

from ..models import Notification


def create_notification(db: Session, user_id: int, type_: str, message: str, link: str | None = None) -> Notification:
    """Create an in-app notification. Caller commits."""
    n = Notification(user_id=user_id, type=type_, message=message, link=link)
    db.add(n)
    return n
